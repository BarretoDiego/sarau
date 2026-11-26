//! Acervo instruments (`docs/instrument-zones.md` §1): family classification and resolution of
//! SFZ regions onto sample items of the same pack, plus an in-memory cache of the result.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::drums;
use crate::sfz::{self, dir_of, join_in_pack, Warnings};

/// Instrument families (the server is the only source of truth for them).
pub const FAMILIES: &[&str] = &[
    "keys",
    "strings",
    "bass",
    "drums",
    "winds",
    "mallets",
    "orchestral",
    "other",
];

/// Folds Portuguese/Latin accents and lowercases.
fn fold(s: &str) -> String {
    s.chars()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            'á' | 'à' | 'â' | 'ã' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'õ' | 'ö' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            'ñ' => 'n',
            c => c,
        })
        .collect()
}

/// A rule matches a whole token (`Exact`) or any substring of the folded text (`Sub`).
enum Word {
    Exact(&'static str),
    Sub(&'static str),
}
use Word::{Exact, Sub};

/// Ordered rules: the first family with a matching word wins. Order matters: mallets before
/// drums' weak "percussão", winds before bass ("bassoon"), keys before strings ("harpsichord").
const RULES: &[(&str, &[Word])] = &[
    (
        "drums",
        &[
            Sub("bateria"),
            Sub("drum"),
            Exact("kit"),
            Sub("snare"),
            Exact("kick"),
            Sub("cymbal"),
            Sub("prato"),
        ],
    ),
    (
        "mallets",
        &[
            Sub("bell"),
            Exact("sino"),
            Exact("sinos"),
            Sub("carrilhao"),
            Exact("hang"),
            Sub("handpan"),
            Sub("marimba"),
            Sub("vibraphone"),
            Sub("vibrafone"),
            Sub("xylophone"),
            Sub("xilofone"),
            Sub("glockenspiel"),
            Sub("celesta"),
            Sub("kalimba"),
            Sub("mallet"),
            Sub("steelpan"),
        ],
    ),
    (
        "winds",
        &[
            Sub("sax"),
            Sub("clarinet"),
            Sub("sopro"),
            Sub("flute"),
            Sub("flauta"),
            Sub("trumpet"),
            Sub("trompete"),
            Sub("trombone"),
            Sub("oboe"),
            Sub("bassoon"),
            Sub("fagote"),
            Exact("tuba"),
            Exact("horn"),
            Sub("trompa"),
            Sub("brass"),
            Sub("metais"),
            Sub("harmonica"),
            Sub("gaita"),
            Sub("recorder"),
            Sub("piccolo"),
            Exact("wind"),
            Exact("winds"),
        ],
    ),
    (
        "bass",
        &[
            Sub("baixo"),
            Exact("bass"),
            Sub("fingerbass"),
            Sub("pickedbass"),
            Sub("bassguitar"),
        ],
    ),
    (
        "keys",
        &[
            Sub("piano"),
            Sub("teclas"),
            Exact("keys"),
            Sub("organ"),
            Sub("orgao"),
            Sub("rhodes"),
            Sub("wurlitzer"),
            Sub("harpsichord"),
            Sub("cravo"),
            Sub("clavinet"),
            Sub("teclado"),
            Sub("keyboard"),
            Sub("accordion"),
            Sub("acordeao"),
            Sub("sanfona"),
        ],
    ),
    (
        "strings",
        &[
            Sub("violao"),
            Sub("guitar"),
            Sub("harp"),
            Sub("cordas"),
            Sub("string"),
            Sub("violin"),
            Sub("violino"),
            Sub("cello"),
            Sub("viola"),
            Sub("ukulele"),
            Sub("banjo"),
            Sub("mandolin"),
            Sub("bandolim"),
            Sub("cavaquinho"),
            Sub("sitar"),
        ],
    ),
    (
        "orchestral",
        &[
            Sub("orquestr"),
            Sub("orchestr"),
            Sub("ensemble"),
            Sub("choir"),
            Exact("coro"),
            Exact("coral"),
            Sub("timpan"),
        ],
    ),
    ("drums", &[Sub("percuss")]),
];

/// Classifies an instrument by its pack name, item name and tags.
pub fn family(pack_name: &str, item_name: &str, tags: &[String]) -> &'static str {
    let mut text = format!("{pack_name} {item_name}");
    for t in tags {
        text.push(' ');
        text.push_str(t);
    }
    let text = fold(&text);
    let tokens: HashSet<&str> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    for (fam, words) in RULES {
        let hit = words.iter().any(|w| match w {
            Exact(w) => tokens.contains(w),
            Sub(w) => text.contains(w),
        });
        if hit {
            return fam;
        }
    }
    "other"
}

/// Maps a stored pack license id to the label shown with instruments.
pub fn license_label(id: &str) -> String {
    match id {
        "cc0" => "CC0-1.0".into(),
        "cc-by" => "CC-BY".into(),
        other => other.into(),
    }
}

/// Version of the resolution rules folded into [`fingerprint`]: bump it when the server
/// starts resolving the same SFZ into different zones, so apps refetch them.
const RESOLVER_VERSION: &str = "zones-v1";

/// Opaque fingerprint of an instrument's resolved zones, sent with `/v1/instruments` and
/// `/v1/items/{id}/instrument` (`docs/instrument-zones.md` §1): sha256 of the SFZ blob, the
/// pack fingerprint (items count + last change, so added/removed samples count), the family
/// (it decides `piece`) and the resolver version. Apps refetch zones when it changes.
pub fn fingerprint(sfz_sha256: &str, pack_fingerprint: &str, family: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    for part in [RESOLVER_VERSION, sfz_sha256, pack_fingerprint, family] {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    hex::encode(hasher.finalize())
}

/// A non-deleted item of the instrument's pack.
#[derive(Debug, Clone)]
pub struct PackFile {
    /// Item id.
    pub item_id: String,
    /// Path inside the pack.
    pub path: String,
    /// Content hash.
    pub sha256: String,
    /// Size in bytes.
    pub size: u64,
    /// Container (lowercase extension).
    pub container: Option<String>,
    /// Item type (`sample`, `loop`, `ir`, `instrument`, …).
    pub item_type: String,
}

/// Path lookup over a pack's items: exact first, then case-insensitive (packs authored on
/// Windows/macOS often disagree with the SFZ on case).
#[derive(Debug, Default)]
pub struct PackIndex {
    files: Vec<PackFile>,
    exact: HashMap<String, usize>,
    folded: HashMap<String, usize>,
}

impl PackIndex {
    /// Builds the index.
    pub fn new(files: Vec<PackFile>) -> Self {
        let mut exact = HashMap::with_capacity(files.len());
        let mut folded = HashMap::with_capacity(files.len());
        for (i, f) in files.iter().enumerate() {
            exact.insert(f.path.clone(), i);
            folded.entry(f.path.to_lowercase()).or_insert(i);
        }
        Self {
            files,
            exact,
            folded,
        }
    }

    /// Finds a file by pack-relative path.
    pub fn find(&self, path: &str) -> Option<&PackFile> {
        self.exact
            .get(path)
            .or_else(|| self.folded.get(&path.to_lowercase()))
            .map(|&i| &self.files[i])
    }
}

/// A playable zone (one SFZ region mapped onto a sample item).
#[derive(Debug, Clone, PartialEq)]
pub struct Zone {
    /// Sample item id.
    pub item_id: String,
    /// Sample blob.
    pub sha256: String,
    /// Sample size.
    pub bytes: u64,
    /// Sample container.
    pub container: Option<String>,
    /// Lowest key.
    pub lokey: u8,
    /// Highest key.
    pub hikey: u8,
    /// Key of the recorded pitch.
    pub root_key: u8,
    /// Lowest velocity.
    pub lovel: u8,
    /// Highest velocity.
    pub hivel: u8,
    /// `tune + 100 × transpose`.
    pub tune_cents: i32,
    /// `volume` in dB.
    pub gain_db: f32,
    /// Round-robin position (1-based).
    pub seq_position: u32,
    /// Round-robin length.
    pub seq_length: u32,
    /// `lorand`.
    pub rand_lo: f32,
    /// `hirand`.
    pub rand_hi: f32,
    /// `loop_mode` after the SFZ default rule.
    pub loop_mode: &'static str,
    /// `loop_start` (frames).
    pub loop_start: Option<u64>,
    /// `loop_end` (frames).
    pub loop_end: Option<u64>,
    /// Drum piece guessed from the sample path / GM note (emitted only for `family = drums`).
    pub piece: &'static str,
}

impl Zone {
    /// Contract JSON. `piece` is set only when `drums` (the instrument's family is `drums`).
    pub fn to_json(&self, drums: bool) -> Value {
        json!({
            "itemId": self.item_id,
            "sha256": self.sha256,
            "bytes": self.bytes,
            "container": self.container,
            "lokey": self.lokey,
            "hikey": self.hikey,
            "rootKey": self.root_key,
            "lovel": self.lovel,
            "hivel": self.hivel,
            "tuneCents": self.tune_cents,
            "gainDb": self.gain_db,
            "seqPosition": self.seq_position,
            "seqLength": self.seq_length,
            "randLo": self.rand_lo,
            "randHi": self.rand_hi,
            "loopMode": self.loop_mode,
            "loopStart": self.loop_start,
            "loopEnd": self.loop_end,
            "piece": if drums { Some(self.piece) } else { None },
        })
    }
}

/// Result of resolving one SFZ against its pack.
#[derive(Debug, Clone, Default)]
pub struct Resolved {
    /// Zones in SFZ order.
    pub zones: Vec<Zone>,
    /// Parser + resolver warnings.
    pub warnings: Vec<String>,
    /// Regions produced by the parser (before sample resolution).
    pub regions: usize,
    /// Distinct sample paths referenced by those regions.
    pub samples_referenced: usize,
    /// Distinct sample paths found in the pack.
    pub samples_resolved: usize,
}

impl Resolved {
    /// `[min lokey, max hikey]`.
    pub fn key_range(&self) -> Option<[u8; 2]> {
        let lo = self.zones.iter().map(|z| z.lokey).min()?;
        let hi = self.zones.iter().map(|z| z.hikey).max()?;
        Some([lo, hi])
    }

    /// Most distinct velocity ranges stacked on one key.
    pub fn velocity_layers(&self) -> usize {
        (0u8..=127)
            .map(|k| {
                self.zones
                    .iter()
                    .filter(|z| z.lokey <= k && k <= z.hikey)
                    .map(|z| (z.lovel, z.hivel))
                    .collect::<HashSet<_>>()
                    .len()
            })
            .max()
            .unwrap_or(0)
    }

    /// Bytes to download: each distinct sample blob once.
    pub fn total_bytes(&self) -> u64 {
        let mut seen = HashSet::new();
        self.zones
            .iter()
            .filter(|z| seen.insert(z.sha256.as_str()))
            .map(|z| z.bytes)
            .sum()
    }
}

const AUDIO_TYPES: &[&str] = &["sample", "loop", "ir"];

/// Decodes SFZ bytes: UTF-8, else Latin-1 (older Windows-authored files).
pub fn decode_text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => bytes.iter().map(|&b| char::from(b)).collect(),
    }
}

/// Parses the SFZ at `sfz_path` (pack-relative) and maps its samples onto `index`.
/// `read` returns the bytes of a blob (used for `#include`d files of the same pack).
pub fn resolve_sfz(
    sfz_path: &str,
    text: &str,
    index: &PackIndex,
    read: &dyn Fn(&str) -> Option<Vec<u8>>,
) -> Resolved {
    let base = dir_of(sfz_path).to_string();
    let mut loader = |inc: &str| -> Option<String> {
        let path = join_in_pack(&base, inc)?;
        let file = index.find(&path)?;
        read(&file.sha256).map(|b| decode_text(&b))
    };
    let parsed = sfz::parse(text, &mut loader);
    let mut warnings = Warnings::default();
    warnings.extend(parsed.warnings);

    let mut zones = Vec::with_capacity(parsed.regions.len());
    let mut referenced = HashSet::new();
    let mut resolved = HashSet::new();
    let mut zone_samples: Vec<&str> = Vec::with_capacity(parsed.regions.len());
    for r in &parsed.regions {
        referenced.insert(r.sample.as_str());
        if r.sample.starts_with('*') {
            warnings.push(format!("gerador interno não suportado: {}", r.sample));
            continue;
        }
        let Some(path) = join_in_pack(&base, &r.sample) else {
            warnings.push_kind(
                "caminho fora do pack",
                format!("caminho fora do pack ignorado: {}", r.sample),
            );
            continue;
        };
        let Some(file) = index
            .find(&path)
            .filter(|f| AUDIO_TYPES.contains(&f.item_type.as_str()))
        else {
            warnings.push_kind("sample ausente", format!("sample ausente no pack: {path}"));
            continue;
        };
        resolved.insert(r.sample.as_str());
        zones.push(Zone {
            item_id: file.item_id.clone(),
            sha256: file.sha256.clone(),
            bytes: file.size,
            container: file.container.clone(),
            lokey: r.lokey,
            hikey: r.hikey,
            root_key: r.pitch_keycenter,
            lovel: r.lovel,
            hivel: r.hivel,
            tune_cents: r.tune.saturating_add(r.transpose.saturating_mul(100)),
            gain_db: r.volume,
            seq_position: r.seq_position,
            seq_length: r.seq_length,
            rand_lo: r.rand_lo,
            rand_hi: r.rand_hi,
            loop_mode: r.loop_mode,
            loop_start: r.loop_start,
            loop_end: r.loop_end,
            piece: "other",
        });
        zone_samples.push(r.sample.as_str());
    }
    let keyed: Vec<(&str, u8)> = zone_samples
        .iter()
        .zip(&zones)
        .map(|(s, z)| (*s, z.lokey))
        .collect();
    for (z, p) in zones.iter_mut().zip(drums::pieces(&keyed)) {
        z.piece = p;
    }
    Resolved {
        regions: parsed.regions.len(),
        samples_referenced: referenced.len(),
        samples_resolved: resolved.len(),
        zones,
        warnings: warnings.finish(),
    }
}

/// Cache key: instrument item, SFZ content and pack fingerprint (item count + last change), so a
/// sample imported later into the pack invalidates the entry.
pub type CacheKey = (String, String, String);

/// In-memory cache of resolved instruments.
#[derive(Debug, Default)]
pub struct InstrumentCache {
    map: Mutex<HashMap<CacheKey, Arc<Resolved>>>,
}

const CACHE_CAP: usize = 1024;

impl InstrumentCache {
    /// Cached result for `key`.
    pub fn get(&self, key: &CacheKey) -> Option<Arc<Resolved>> {
        self.lock().get(key).cloned()
    }

    /// Stores a result (clears everything past [`CACHE_CAP`] entries).
    pub fn put(&self, key: CacheKey, value: Arc<Resolved>) {
        let mut map = self.lock();
        if map.len() >= CACHE_CAP {
            map.clear();
        }
        map.insert(key, value);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<CacheKey, Arc<Resolved>>> {
        match self.map.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn fingerprint_covers_sfz_pack_and_family() {
        let base = fingerprint("aa", "3:10", "keys");
        assert_eq!(base, fingerprint("aa", "3:10", "keys"));
        assert_eq!(base.len(), 64);
        for other in [
            fingerprint("ab", "3:10", "keys"),
            fingerprint("aa", "4:11", "keys"),
            fingerprint("aa", "3:10", "drums"),
            // Parts are separated: moving a character between them changes the hash.
            fingerprint("aa3", ":10", "keys"),
        ] {
            assert_ne!(other, base);
        }
    }

    use super::*;

    fn tags(t: &[&str]) -> Vec<String> {
        t.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn family_should_classify_the_live_acervo_instruments() {
        let cases: &[(&str, &str, &[&str], &str)] = &[
            (
                "Meta Open Sound - Piano 1.0.0",
                "meta-piano",
                &[
                    "acustico",
                    "instrument",
                    "meta-piano",
                    "multisamples",
                    "piano",
                    "teclas",
                ],
                "keys",
            ),
            (
                "Meta Open Sound - Violão Nylon 1.0.0",
                "meta-nylon-guitar",
                &["acustico", "guitarra", "instrument", "nylon", "violao"],
                "strings",
            ),
            (
                "Meta Open Sound - Violão Aço 1.0.0",
                "meta-steel-guitar",
                &["aco", "acustico", "guitarra", "violao"],
                "strings",
            ),
            (
                "FreePats - Baixo Yamaha Dedilhado",
                "FingerBassYR 20190930",
                &["baixo", "dedilhado", "eletrico", "flac"],
                "bass",
            ),
            (
                "FreePats - Baixo Yamaha Palheta",
                "PickedBassYR 20190930",
                &["baixo", "eletrico", "palheta"],
                "bass",
            ),
            (
                "FreePats - Hang Ré Menor",
                "Hang-D-minor 20220330",
                &["handpan", "hang", "percussao"],
                "mallets",
            ),
            (
                "FreePats - Sinos Tubulares",
                "TubularBells 20241130",
                &["orquestral", "percussao", "sinos"],
                "mallets",
            ),
            (
                "FreePats - Guitarra Elétrica Clean",
                "EGuitarFSBS-clean bridge small 20260807",
                &["clean", "eletrica", "guitarra"],
                "strings",
            ),
            (
                "FreePats - Bateria Acústica MuldjordKit",
                "MuldjordKit 20201018",
                &["acustica", "bateria", "percussao"],
                "drums",
            ),
            (
                "FreePats - Clarinete",
                "Clarinet-20190818",
                &["acustico", "clarinete", "sopros"],
                "winds",
            ),
            (
                "FreePats - Harpa de Concerto",
                "ConcertHarp-small-20200702",
                &["acustico", "cordas", "harpa", "orquestra"],
                "strings",
            ),
            (
                "FreePats - Sax Tenor",
                "TenorSaxophone-20200717",
                &["acustico", "sax", "sopros", "tenor"],
                "winds",
            ),
        ];
        for (pack, item, t, want) in cases {
            assert_eq!(family(pack, item, &tags(t)), *want, "{pack} / {item}");
        }
    }

    #[test]
    fn family_should_handle_edge_words() {
        assert_eq!(family("Orchestra", "Bassoon", &[]), "winds");
        assert_eq!(family("Old", "Harpsichord", &[]), "keys");
        assert_eq!(family("World", "Djembe", &tags(&["percussao"])), "drums");
        assert_eq!(family("Strings", "Ensemble", &[]), "strings");
        assert_eq!(family("Film", "Choir Aahs", &[]), "orchestral");
        assert_eq!(family("Synth", "Pad", &[]), "other");
        assert!(FAMILIES.contains(&family("x", "y", &[])));
    }

    fn file(path: &str, kind: &str) -> PackFile {
        PackFile {
            item_id: format!("itm_{path}"),
            path: path.into(),
            sha256: format!("{:0>64}", path.len()),
            size: 100,
            container: path.rsplit_once('.').map(|(_, e)| e.to_lowercase()),
            item_type: kind.into(),
        }
    }

    #[test]
    fn resolve_should_map_samples_relative_to_the_sfz_case_insensitively() {
        let index = PackIndex::new(vec![
            file("Pack/Inst/piano.sfz", "instrument"),
            file("Pack/Inst/Samples/C4.flac", "sample"),
            file("Pack/Shared/D4.wav", "sample"),
            file("Pack/Inst/inc.sfz", "instrument"),
        ]);
        let text = "<control> default_path=samples\\\n<region> key=60 sample=c4.FLAC\n\
                    <region> key=62 sample=..\\Shared\\D4.wav transpose=-1 tune=20\n\
                    <region> key=64 sample=../../../../etc/passwd\n\
                    <region> key=65 sample=E4.wav\n\
                    <region> key=66 sample=*sine";
        let r = resolve_sfz("Pack/Inst/piano.sfz", text, &index, &|_| None);
        assert_eq!(r.zones.len(), 1, "{:?}", r.warnings);
        assert_eq!(r.zones[0].item_id, "itm_Pack/Inst/Samples/C4.flac");
        // default_path also prefixes the second sample: samples/../Shared → Pack/Inst/Shared.
        assert!(r
            .warnings
            .contains(&"sample ausente no pack: Pack/Inst/Shared/D4.wav".to_string()));
        assert!(r
            .warnings
            .iter()
            .any(|w| w.starts_with("caminho fora do pack ignorado")));
        assert_eq!(r.samples_referenced, 5);
        assert_eq!(r.samples_resolved, 1);

        let text = "<region> key=62 sample=../Shared/D4.wav transpose=-1 tune=20 volume=-3.5";
        let r = resolve_sfz("Pack/Inst/piano.sfz", text, &index, &|_| None);
        assert_eq!(r.zones[0].tune_cents, -80);
        assert_eq!(r.zones[0].gain_db, -3.5);
        assert_eq!(r.zones[0].container.as_deref(), Some("wav"));
    }

    #[test]
    fn resolve_should_follow_includes_inside_the_pack_only() {
        let index = PackIndex::new(vec![
            file("Pack/main.sfz", "instrument"),
            file("Pack/parts/kick.sfz", "instrument"),
            file("Pack/s/kick.wav", "sample"),
        ]);
        let read = |sha: &str| -> Option<Vec<u8>> {
            (sha == file("Pack/parts/kick.sfz", "").sha256)
                .then(|| b"<region> key=36 sample=s/kick.wav".to_vec())
        };
        let r = resolve_sfz(
            "Pack/main.sfz",
            "#include \"parts/kick.sfz\"\n#include \"../../outside.sfz\"",
            &index,
            &read,
        );
        assert_eq!(r.zones.len(), 1, "{:?}", r.warnings);
        assert!(r
            .warnings
            .iter()
            .any(|w| w.contains("#include não encontrado no pack: ../../outside.sfz")));
    }

    #[test]
    fn summaries_should_derive_from_zones() {
        let z = |lokey, hikey, lovel, hivel, sha: &str, bytes| Zone {
            item_id: "i".into(),
            sha256: sha.into(),
            bytes,
            container: None,
            lokey,
            hikey,
            root_key: lokey,
            lovel,
            hivel,
            tune_cents: 0,
            gain_db: 0.0,
            seq_position: 1,
            seq_length: 1,
            rand_lo: 0.0,
            rand_hi: 1.0,
            loop_mode: "no_loop",
            loop_start: None,
            loop_end: None,
            piece: "other",
        };
        let r = Resolved {
            zones: vec![
                z(21, 40, 1, 64, "a", 10),
                z(21, 40, 65, 127, "b", 20),
                z(41, 108, 1, 127, "a", 10),
            ],
            ..Default::default()
        };
        assert_eq!(r.key_range(), Some([21, 108]));
        assert_eq!(r.velocity_layers(), 2);
        assert_eq!(r.total_bytes(), 30);
        assert_eq!(Resolved::default().key_range(), None);
    }

    #[test]
    fn decode_text_should_fall_back_to_latin1() {
        assert_eq!(decode_text("Violão".as_bytes()), "Violão");
        assert_eq!(decode_text(&[b'V', 0xE3, b'o']), "Vão");
    }
}
