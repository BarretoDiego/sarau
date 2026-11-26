//! Pure SFZ parser (`docs/instrument-zones.md` §1): turns the text of an `.sfz` file into a flat
//! list of playable regions, with header inheritance resolved.
//!
//! Supported: headers `<control>` (`default_path`, `note_offset`, `octave_offset`), `<global>`,
//! `<master>`, `<group>`, `<region>`; opcodes `sample`, `lokey`, `hikey`, `key`,
//! `pitch_keycenter`, `lovel`, `hivel`, `tune`, `transpose`, `volume`, `seq_position`,
//! `seq_length`, `lorand`, `hirand`, `loop_mode`, `loop_start`, `loop_end` (and the v1 spellings
//! `loopmode`/`loopstart`/`loopend`); note names (`c4 = 60`, `c#4`, `db4`, `c-1 = 0`); `#define $VAR value` and
//! `#include "file"` (through a loader callback, so the caller decides what can be read);
//! `//` and `/* */` comments; Windows backslash paths; quoted values; sample paths with spaces
//! (a value runs to the end of the line or to the next `opcode=`).
//!
//! Playability filters, so the zones are what a player hears by default: regions with
//! `trigger=release` (or `release_key`) are dropped, keyswitched regions keep only the default
//! articulation (`sw_last == sw_default`, or the lowest `sw_last` without a default), and
//! `lochan`/`hichan` keep only regions that answer MIDI channel 1. Every other opcode is ignored and
//! reported once in `warnings`.

use std::collections::{HashMap, HashSet};

/// Region after inheritance, ready to be mapped onto a sample file.
#[derive(Debug, Clone, PartialEq)]
pub struct Region {
    /// Sample path as written (with `default_path` prepended, `\` turned into `/`).
    pub sample: String,
    /// Lowest key (MIDI, already shifted by `note_offset` / `octave_offset`).
    pub lokey: u8,
    /// Highest key.
    pub hikey: u8,
    /// Key at which the sample plays at its recorded pitch.
    pub pitch_keycenter: u8,
    /// Lowest velocity.
    pub lovel: u8,
    /// Highest velocity.
    pub hivel: u8,
    /// Fine tuning in cents (`tune`).
    pub tune: i32,
    /// Transposition in semitones (`transpose`).
    pub transpose: i32,
    /// Gain in dB (`volume`).
    pub volume: f32,
    /// Round-robin position (`seq_position`, 1-based).
    pub seq_position: u32,
    /// Round-robin length (`seq_length`).
    pub seq_length: u32,
    /// Random round-robin lower bound (`lorand`, 0.0–1.0).
    pub rand_lo: f32,
    /// Random round-robin upper bound (`hirand`).
    pub rand_hi: f32,
    /// `loop_mode` (`no_loop|one_shot|loop_continuous|loop_sustain`), with the SFZ default rule:
    /// explicit value, else `loop_continuous` when the SFZ gives both loop points, else `no_loop`.
    pub loop_mode: &'static str,
    /// `loop_start` in sample frames.
    pub loop_start: Option<u64>,
    /// `loop_end` in sample frames.
    pub loop_end: Option<u64>,
}

/// Result of [`parse`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Parsed {
    /// Playable regions, in file order.
    pub regions: Vec<Region>,
    /// Deduplicated human-readable warnings (Portuguese, shown to the user).
    pub warnings: Vec<String>,
}

/// Max `#include` nesting (also stops include cycles).
const MAX_INCLUDE_DEPTH: usize = 8;
/// Largest SFZ (or included file) read: real instruments are a few hundred KB at most.
pub const MAX_SFZ_BYTES: u64 = 4 * 1024 * 1024;
/// Budget of the whole expansion (the SFZ plus every `#include`, counted each time it is
/// included): a file including itself k times would otherwise expand k^depth times.
const MAX_EXPANDED_BYTES: usize = 16 * 1024 * 1024;
/// Lines parsed over the whole expansion.
const MAX_EXPANDED_LINES: usize = 400_000;
/// `#include` directives followed over the whole expansion.
const MAX_INCLUDES: usize = 1_024;
/// Caps the number of individual warnings of one repetitive kind (missing samples, bad values).
pub const MAX_WARNINGS_PER_KIND: usize = 20;

/// Deduplicating warning collector with per-kind caps.
#[derive(Debug, Default)]
pub struct Warnings {
    list: Vec<String>,
    seen: HashSet<String>,
    per_kind: HashMap<&'static str, usize>,
}

impl Warnings {
    /// Adds a warning once.
    pub fn push(&mut self, msg: impl Into<String>) {
        let msg = msg.into();
        if self.seen.insert(msg.clone()) {
            self.list.push(msg);
        }
    }

    /// Adds a warning of a repetitive `kind`; past [`MAX_WARNINGS_PER_KIND`] only counts it.
    pub fn push_kind(&mut self, kind: &'static str, msg: impl Into<String>) {
        let msg = msg.into();
        if self.seen.contains(&msg) {
            return;
        }
        let n = self.per_kind.entry(kind).or_insert(0);
        *n += 1;
        if *n <= MAX_WARNINGS_PER_KIND {
            self.push(msg);
        }
    }

    /// Final list, with a summary line for each capped kind.
    pub fn finish(mut self) -> Vec<String> {
        let mut kinds: Vec<_> = self.per_kind.iter().map(|(k, n)| (*k, *n)).collect();
        kinds.sort_unstable();
        for (kind, n) in kinds {
            if n > MAX_WARNINGS_PER_KIND {
                self.list.push(format!(
                    "… e mais {} avisos: {kind}",
                    n - MAX_WARNINGS_PER_KIND
                ));
            }
        }
        self.list
    }

    /// Moves existing warnings (e.g. from the parser) into this collector.
    pub fn extend(&mut self, other: impl IntoIterator<Item = String>) {
        for w in other {
            self.push(w);
        }
    }
}

/// Parses a MIDI note number or a note name. `c4 = 60`, `c-1 = 0`, sharps `#`/`s`, flats `b`.
pub fn parse_note(raw: &str) -> Option<i32> {
    let s = raw.trim();
    if let Some(n) = parse_number(s) {
        return Some(n.round() as i32);
    }
    let lower = s.to_ascii_lowercase();
    let mut chars = lower.chars().peekable();
    let base = match chars.next()? {
        'c' => 0,
        'd' => 2,
        'e' => 4,
        'f' => 5,
        'g' => 7,
        'a' => 9,
        'b' => 11,
        _ => return None,
    };
    let mut semis = base;
    match chars.peek() {
        Some('#') | Some('s') | Some('♯') => {
            semis += 1;
            chars.next();
        }
        Some('b') | Some('♭') => {
            semis -= 1;
            chars.next();
        }
        _ => {}
    }
    let octave: String = chars.collect();
    let octave: i32 = octave.parse().ok()?;
    Some((octave + 1) * 12 + semis)
}

fn parse_number(s: &str) -> Option<f64> {
    let v: f64 = s.trim().parse().ok()?;
    v.is_finite().then_some(v)
}

/// Joins `rel` (SFZ-relative, any slash style) onto `base_dir` (pack-relative, `/`-separated) and
/// normalises `.`/`..`. Returns `None` when the path is absolute or escapes the pack root.
pub fn join_in_pack(base_dir: &str, rel: &str) -> Option<String> {
    let rel = rel.trim().replace('\\', "/");
    if rel.is_empty()
        || rel.starts_with('/')
        || rel.contains('\0')
        || rel.as_bytes().get(1) == Some(&b':')
    {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for comp in base_dir.split('/').chain(rel.split('/')) {
        match comp {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            c => parts.push(c),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Directory part of a pack-relative path (`a/b/x.sfz` → `a/b`, `x.sfz` → ``).
pub fn dir_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

/// Strips `/* */` comments (keeping line breaks) and `//` comments.
fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let block = rest.find("/*");
        let line = rest.find("//");
        match (block, line) {
            (Some(b), l) if l.is_none_or(|l| b < l) => {
                out.push_str(&rest[..b]);
                match rest[b + 2..].find("*/") {
                    Some(end) => {
                        let inner = &rest[b + 2..b + 2 + end];
                        out.extend(std::iter::repeat_n('\n', inner.matches('\n').count()));
                        out.push(' ');
                        rest = &rest[b + 2 + end + 2..];
                    }
                    None => return out,
                }
            }
            (_, Some(l)) => {
                out.push_str(&rest[..l]);
                match rest[l..].find('\n') {
                    Some(nl) => rest = &rest[l + nl..],
                    None => return out,
                }
            }
            _ => {
                out.push_str(rest);
                return out;
            }
        }
    }
}

/// Opcodes that become zone fields or drive the playability filters (never warned about).
const KNOWN: &[&str] = &[
    "sample",
    "lokey",
    "hikey",
    "key",
    "pitch_keycenter",
    "lovel",
    "hivel",
    "tune",
    "transpose",
    "volume",
    "seq_position",
    "seq_length",
    "lorand",
    "hirand",
    "loop_mode",
    "loop_start",
    "loop_end",
    "sw_last",
    "sw_default",
    "sw_lokey",
    "sw_hikey",
    "lochan",
    "hichan",
    "trigger",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Level {
    None,
    Control,
    Global,
    Master,
    Group,
    Region,
    Ignored,
}

type Opcodes = HashMap<String, String>;

/// A region before the keyswitch filter (needs the whole file to pick a default).
struct Pending {
    region: Region,
    sw_last: Option<i32>,
    sw_default: Option<i32>,
}

struct Parser<'a> {
    loader: &'a mut dyn FnMut(&str) -> Option<String>,
    defines: Vec<(String, String)>,
    warnings: Warnings,
    level: Level,
    global: Opcodes,
    master: Opcodes,
    group: Opcodes,
    region: Opcodes,
    default_path: String,
    note_offset: i32,
    octave_offset: i32,
    pending: Vec<Pending>,
    dropped_release: usize,
    dropped_channel: usize,
    dropped_no_sample: usize,
    dropped_no_key: usize,
    expanded_bytes: usize,
    expanded_lines: usize,
    includes: usize,
    /// The expansion budget ran out: nothing more is read or parsed.
    exhausted: bool,
}

/// Parses SFZ text. `loader` receives each `#include` path exactly as written and returns its
/// text (or `None` when it cannot be read inside the pack: a warning is recorded).
pub fn parse(text: &str, loader: &mut dyn FnMut(&str) -> Option<String>) -> Parsed {
    let mut p = Parser {
        loader,
        defines: Vec::new(),
        warnings: Warnings::default(),
        level: Level::None,
        global: Opcodes::new(),
        master: Opcodes::new(),
        group: Opcodes::new(),
        region: Opcodes::new(),
        default_path: String::new(),
        note_offset: 0,
        octave_offset: 0,
        pending: Vec::new(),
        dropped_release: 0,
        dropped_channel: 0,
        dropped_no_sample: 0,
        dropped_no_key: 0,
        expanded_bytes: 0,
        expanded_lines: 0,
        includes: 0,
        exhausted: false,
    };
    p.text(text, 0);
    p.flush();
    p.finish()
}

impl Parser<'_> {
    /// Stops the expansion with one warning (the regions parsed so far are kept).
    fn exhaust(&mut self, what: &str) {
        if !self.exhausted {
            self.exhausted = true;
            self.warnings
                .push(format!("SFZ grande demais ({what}); o resto foi ignorado"));
        }
    }

    fn text(&mut self, text: &str, depth: usize) {
        if self.exhausted {
            return;
        }
        if u64::try_from(text.len()).unwrap_or(u64::MAX) > MAX_SFZ_BYTES {
            self.exhaust("arquivo acima de 4 MB");
            return;
        }
        self.expanded_bytes = self.expanded_bytes.saturating_add(text.len());
        if self.expanded_bytes > MAX_EXPANDED_BYTES {
            self.exhaust("mais de 16 MB com os #include");
            return;
        }
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let clean = strip_comments(text);
        for raw_line in clean.lines() {
            if self.exhausted {
                return;
            }
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            self.expanded_lines += 1;
            if self.expanded_lines > MAX_EXPANDED_LINES {
                self.exhaust("linhas demais com os #include");
                return;
            }
            if let Some(rest) = line.strip_prefix("#define") {
                self.define(rest);
                continue;
            }
            if let Some(rest) = line.strip_prefix("#include") {
                self.include(rest, depth);
                continue;
            }
            let line = self.substitute(line);
            self.line(&line);
        }
    }

    fn define(&mut self, rest: &str) {
        let rest = rest.trim();
        let (name, value) = rest
            .split_once(char::is_whitespace)
            .map_or((rest, ""), |(n, v)| (n, v.trim()));
        if !name.starts_with('$') || name.len() < 2 {
            self.warnings.push(format!("#define inválido: {rest}"));
            return;
        }
        let name = name[1..].to_string();
        let value = unquote(value).to_string();
        self.defines.retain(|(n, _)| *n != name);
        self.defines.push((name, value));
    }

    fn include(&mut self, rest: &str, depth: usize) {
        let path = unquote(rest.trim()).to_string();
        if depth + 1 > MAX_INCLUDE_DEPTH {
            self.warnings
                .push(format!("#include aninhado demais, ignorado: {path}"));
            return;
        }
        self.includes += 1;
        if self.includes > MAX_INCLUDES {
            self.exhaust("#include demais");
            return;
        }
        let path = self.substitute(&path);
        match (self.loader)(&path) {
            Some(inner) => self.text(&inner, depth + 1),
            None => self
                .warnings
                .push(format!("#include não encontrado no pack: {path}")),
        }
    }

    /// Replaces `$NAME` with the longest defined variable that prefixes the identifier.
    fn substitute(&mut self, line: &str) -> String {
        if !line.contains('$') {
            return line.to_string();
        }
        let mut out = String::with_capacity(line.len());
        let mut rest = line;
        while let Some(pos) = rest.find('$') {
            out.push_str(&rest[..pos]);
            let after = &rest[pos + 1..];
            let ident_len = after
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(after.len());
            let ident = &after[..ident_len];
            let best = self
                .defines
                .iter()
                .filter(|(n, _)| ident.starts_with(n.as_str()))
                .max_by_key(|(n, _)| n.len());
            match best {
                Some((n, v)) => {
                    out.push_str(v);
                    rest = &after[n.len()..];
                }
                None => {
                    if !ident.is_empty() {
                        self.warnings
                            .push(format!("variável não definida: ${ident}"));
                    }
                    out.push('$');
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        out
    }

    fn line(&mut self, line: &str) {
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i].is_ascii_whitespace() {
                i += 1;
                continue;
            }
            if bytes[i] == b'<' {
                let Some(end) = line[i..].find('>') else {
                    self.warnings
                        .push(format!("cabeçalho malformado: {}", &line[i..]));
                    return;
                };
                let name = line[i + 1..i + end].trim().to_ascii_lowercase();
                self.header(&name);
                i += end + 1;
                continue;
            }
            // opcode=value
            let start = i;
            while i < bytes.len() && is_ident(bytes[i]) {
                i += 1;
            }
            if i == start || i >= bytes.len() || bytes[i] != b'=' {
                // Garbage: skip to the next whitespace.
                let skip_end = line[start..]
                    .find(char::is_whitespace)
                    .map_or(line.len(), |e| start + e.max(1));
                self.warnings.push_kind(
                    "texto não reconhecido",
                    format!("texto não reconhecido: {}", &line[start..skip_end]),
                );
                i = skip_end;
                continue;
            }
            let name = line[start..i].to_string();
            i += 1; // '='
            let (value, next) = value_at(line, i);
            self.opcode(&name, value);
            i = next;
        }
    }

    fn header(&mut self, name: &str) {
        self.flush();
        match name {
            "control" => {
                self.level = Level::Control;
            }
            "global" => {
                self.level = Level::Global;
                self.global.clear();
                self.master.clear();
                self.group.clear();
            }
            "master" => {
                self.level = Level::Master;
                self.master.clear();
                self.group.clear();
            }
            "group" => {
                self.level = Level::Group;
                self.group.clear();
            }
            "region" => {
                self.level = Level::Region;
            }
            other => {
                self.level = Level::Ignored;
                self.warnings.push(format!("cabeçalho ignorado: <{other}>"));
            }
        }
    }

    fn opcode(&mut self, name: &str, value: &str) {
        let name = name.to_ascii_lowercase();
        let value = unquote(value).to_string();
        match self.level {
            Level::Ignored => {}
            Level::None => self
                .warnings
                .push(format!("opcode fora de cabeçalho ignorado: {name}")),
            Level::Control => match name.as_str() {
                "default_path" => self.default_path = value.replace('\\', "/"),
                "note_offset" => self.note_offset = self.int(&name, &value, 0),
                "octave_offset" => self.octave_offset = self.int(&name, &value, 0),
                _ => self.unknown(&name),
            },
            level => {
                // SFZ v1 spellings of the loop opcodes.
                let name = match name.as_str() {
                    "loopmode" => "loop_mode".to_string(),
                    "loopstart" => "loop_start".to_string(),
                    "loopend" => "loop_end".to_string(),
                    _ => name,
                };
                if !KNOWN.contains(&name.as_str()) {
                    self.unknown(&name);
                    return;
                }
                let map = match level {
                    Level::Global => &mut self.global,
                    Level::Master => &mut self.master,
                    Level::Group => &mut self.group,
                    _ => &mut self.region,
                };
                if name == "key" {
                    for k in ["lokey", "hikey", "pitch_keycenter"] {
                        map.insert(k.to_string(), value.clone());
                    }
                }
                if name == "sample" {
                    // The default_path in effect when the sample is declared.
                    let joined = format!("{}{}", self.default_path, value.replace('\\', "/"));
                    map.insert(name, joined);
                } else {
                    map.insert(name, value);
                }
            }
        }
    }

    fn unknown(&mut self, name: &str) {
        // `amp_velcurve_48`, `eq1_freq` … are one warning each family.
        let normalized: String = {
            let trimmed = name.trim_end_matches(|c: char| c.is_ascii_digit());
            if trimmed.len() < name.len() && trimmed.ends_with('_') {
                format!("{trimmed}N")
            } else {
                name.to_string()
            }
        };
        self.warnings.push(format!("opcode ignorado: {normalized}"));
    }

    fn int(&mut self, name: &str, value: &str, default: i32) -> i32 {
        match parse_number(value) {
            Some(v) => v.round() as i32,
            None => {
                self.warnings
                    .push_kind("valor inválido", format!("valor inválido: {name}={value}"));
                default
            }
        }
    }

    fn float(&mut self, name: &str, value: &str, default: f32) -> f32 {
        match parse_number(value) {
            Some(v) => v as f32,
            None => {
                self.warnings
                    .push_kind("valor inválido", format!("valor inválido: {name}={value}"));
                default
            }
        }
    }

    fn frames(&mut self, name: &str, value: &str) -> Option<u64> {
        match parse_number(value) {
            Some(v) if v >= 0.0 => Some(v.round() as u64),
            _ => {
                self.warnings
                    .push_kind("valor inválido", format!("valor inválido: {name}={value}"));
                None
            }
        }
    }

    fn note(&mut self, name: &str, value: &str, default: i32) -> i32 {
        match parse_note(value) {
            Some(v) => v,
            None => {
                self.warnings
                    .push_kind("valor inválido", format!("valor inválido: {name}={value}"));
                default
            }
        }
    }

    /// Ends the current region (if any) and stores it.
    fn flush(&mut self) {
        if self.level != Level::Region {
            return;
        }
        self.level = Level::None;
        let mut merged = self.global.clone();
        for layer in [&self.master, &self.group, &self.region] {
            for (k, v) in layer {
                merged.insert(k.clone(), v.clone());
            }
        }
        self.region.clear();
        let get = |k: &str| merged.get(k).map(String::as_str);

        let Some(sample) = get("sample").filter(|s| !s.trim().is_empty()) else {
            self.dropped_no_sample += 1;
            return;
        };
        let sample = sample.trim().to_string();
        if let Some(trigger) = get("trigger") {
            if matches!(trigger.trim(), "release" | "release_key") {
                self.dropped_release += 1;
                return;
            }
        }
        let lochan = get("lochan").map_or(1, |v| self.int("lochan", v, 1));
        let hichan = get("hichan").map_or(16, |v| self.int("hichan", v, 16));
        if !(lochan..=hichan).contains(&1) {
            self.dropped_channel += 1;
            return;
        }

        let offset = self.note_offset + 12 * self.octave_offset;
        let lokey = get("lokey").map_or(0, |v| self.note("lokey", v, 0));
        let hikey = get("hikey").map_or(127, |v| self.note("hikey", v, 127));
        let center = match get("pitch_keycenter") {
            Some(v) if v.trim().eq_ignore_ascii_case("sample") => {
                self.warnings
                    .push("pitch_keycenter=sample não suportado: usando a nota da região ou 60");
                if lokey == hikey {
                    lokey
                } else {
                    60
                }
            }
            Some(v) => self.note("pitch_keycenter", v, 60),
            None => 60,
        };
        if lokey < 0 || hikey < 0 || hikey < lokey {
            self.dropped_no_key += 1;
            return;
        }
        let shift = |k: i32| (k - offset).clamp(0, 127) as u8;
        let lovel = get("lovel").map_or(1, |v| self.int("lovel", v, 1));
        let hivel = get("hivel").map_or(127, |v| self.int("hivel", v, 127));
        let volume = match get("volume") {
            Some(v) => match parse_number(v) {
                Some(x) => x as f32,
                None => {
                    self.warnings
                        .push_kind("valor inválido", format!("valor inválido: volume={v}"));
                    0.0
                }
            },
            None => 0.0,
        };
        let tune = get("tune").map_or(0, |v| self.int("tune", v, 0));
        let transpose = get("transpose").map_or(0, |v| self.int("transpose", v, 0));
        let seq_position = get("seq_position").map_or(1, |v| self.int("seq_position", v, 1));
        let seq_length = get("seq_length").map_or(1, |v| self.int("seq_length", v, 1));
        let rand_lo = get("lorand").map_or(0.0, |v| self.float("lorand", v, 0.0));
        let rand_hi = get("hirand").map_or(1.0, |v| self.float("hirand", v, 1.0));
        let loop_start = get("loop_start").and_then(|v| self.frames("loop_start", v));
        let loop_end = get("loop_end").and_then(|v| self.frames("loop_end", v));
        let loop_mode = match get("loop_mode").map(str::trim) {
            Some(m) => match LOOP_MODES.iter().find(|x| **x == m) {
                Some(x) => *x,
                None => {
                    self.warnings
                        .push_kind("valor inválido", format!("valor inválido: loop_mode={m}"));
                    default_loop_mode(loop_start, loop_end)
                }
            },
            None => default_loop_mode(loop_start, loop_end),
        };
        let sw_last = get("sw_last").map(|v| self.note("sw_last", v, -1));
        let sw_default = get("sw_default").map(|v| self.note("sw_default", v, -1));

        self.pending.push(Pending {
            region: Region {
                sample,
                lokey: shift(lokey),
                hikey: shift(hikey),
                pitch_keycenter: shift(center),
                lovel: lovel.clamp(0, 127) as u8,
                hivel: hivel.clamp(0, 127) as u8,
                tune,
                transpose,
                volume,
                seq_position: seq_position.max(1) as u32,
                seq_length: seq_length.max(1) as u32,
                rand_lo: rand_lo.clamp(0.0, 1.0),
                rand_hi: rand_hi.clamp(0.0, 1.0),
                loop_mode,
                loop_start,
                loop_end,
            },
            sw_last,
            sw_default,
        });
    }

    fn finish(self) -> Parsed {
        // Keyswitches: keep the default articulation.
        let fallback_sw = self
            .pending
            .iter()
            .filter(|p| p.sw_default.is_none())
            .filter_map(|p| p.sw_last)
            .min();
        let before = self.pending.len();
        let regions: Vec<Region> = self
            .pending
            .into_iter()
            .filter(|p| match p.sw_last {
                None => true,
                Some(last) => Some(last) == p.sw_default.or(fallback_sw),
            })
            .map(|p| p.region)
            .collect();
        let dropped_sw = before - regions.len();
        let mut w = self.warnings;
        if dropped_sw > 0 {
            w.push(format!(
                "{dropped_sw} regiões de outras articulações (keyswitch) ignoradas; usando a padrão"
            ));
        }
        if self.dropped_channel > 0 {
            w.push(format!(
                "{} regiões fora do canal MIDI 1 ignoradas",
                self.dropped_channel
            ));
        }
        if self.dropped_release > 0 {
            w.push(format!(
                "{} regiões trigger=release ignoradas",
                self.dropped_release
            ));
        }
        if self.dropped_no_sample > 0 {
            w.push(format!(
                "{} regiões sem sample ignoradas",
                self.dropped_no_sample
            ));
        }
        if self.dropped_no_key > 0 {
            w.push(format!(
                "{} regiões sem faixa de teclas ignoradas",
                self.dropped_no_key
            ));
        }
        Parsed {
            regions,
            warnings: w.finish(),
        }
    }
}

/// Valid `loop_mode` values.
pub const LOOP_MODES: &[&str] = &["no_loop", "one_shot", "loop_continuous", "loop_sustain"];

/// SFZ default without `loop_mode`: the sample's own loop decides; the server does not read audio,
/// so loop points given in the SFZ stand for it.
fn default_loop_mode(start: Option<u64>, end: Option<u64>) -> &'static str {
    if start.is_some() && end.is_some() {
        "loop_continuous"
    } else {
        "no_loop"
    }
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn unquote(s: &str) -> &str {
    let s = s.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

/// Reads a value starting at `start`: a quoted string, or everything up to the next
/// `<header>`, the next ` opcode=` or the end of the line. Returns `(value, next index)`.
fn value_at(line: &str, start: usize) -> (&str, usize) {
    let bytes = line.as_bytes();
    let mut i = start;
    while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'"' {
        if let Some(end) = line[i + 1..].find('"') {
            return (&line[i + 1..i + 1 + end], i + 1 + end + 1);
        }
    }
    let begin = i;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            break;
        }
        if bytes[i].is_ascii_whitespace() {
            // Does an `ident=` start after this run of whitespace?
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let id_start = j;
            while j < bytes.len() && is_ident(bytes[j]) {
                j += 1;
            }
            if j < bytes.len() && j > id_start && bytes[j] == b'=' {
                break;
            }
            if j < bytes.len() && bytes[j] == b'<' && j == id_start {
                break;
            }
        }
        i += 1;
    }
    (line[begin..i].trim_end(), i)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_includes(_: &str) -> Option<String> {
        None
    }

    fn parse_str(text: &str) -> Parsed {
        parse(text, &mut no_includes)
    }

    #[test]
    fn parse_note_should_accept_numbers_names_sharps_and_flats() {
        assert_eq!(parse_note("60"), Some(60));
        assert_eq!(parse_note("c4"), Some(60));
        assert_eq!(parse_note("C4"), Some(60));
        assert_eq!(parse_note("c#4"), Some(61));
        assert_eq!(parse_note("db4"), Some(61));
        assert_eq!(parse_note("a0"), Some(21));
        assert_eq!(parse_note("c-1"), Some(0));
        assert_eq!(parse_note("g9"), Some(127));
        assert_eq!(parse_note("bb3"), Some(58));
        assert_eq!(parse_note("fs2"), Some(42));
        assert_eq!(parse_note("h4"), None);
        assert_eq!(parse_note("c"), None);
    }

    #[test]
    fn regions_should_inherit_from_global_master_group_and_override_in_order() {
        let p = parse_str(
            "<global> volume=-6 lovel=1 hivel=127 tune=5\n\
             <master> transpose=-12\n\
             <group> lovel=64 key=c4\n\
             <region> sample=a.wav\n\
             <region> sample=b.wav hivel=100 volume=-3 key=62\n\
             <group>\n\
             <region> sample=c.wav lokey=10 hikey=20\n",
        );
        assert_eq!(p.regions.len(), 3, "{:?}", p.warnings);
        let a = &p.regions[0];
        assert_eq!(
            (a.lokey, a.hikey, a.pitch_keycenter, a.lovel, a.hivel),
            (60, 60, 60, 64, 127)
        );
        assert_eq!((a.tune, a.transpose, a.volume), (5, -12, -6.0));
        let b = &p.regions[1];
        assert_eq!((b.lokey, b.hikey, b.pitch_keycenter), (62, 62, 62));
        assert_eq!((b.lovel, b.hivel, b.volume), (64, 100, -3.0));
        // A new <group> clears group opcodes but keeps global and master.
        let c = &p.regions[2];
        assert_eq!((c.lokey, c.hikey, c.pitch_keycenter), (10, 20, 60));
        assert_eq!((c.lovel, c.transpose, c.volume), (1, -12, -6.0));
        assert!(p.warnings.is_empty(), "{:?}", p.warnings);
    }

    #[test]
    fn new_global_and_master_should_reset_lower_levels() {
        let p = parse_str(
            "<global> tune=7 <master> transpose=2 <group> volume=-1\n\
             <global> lovel=10\n<region> sample=x.wav\n\
             <master> hivel=90 <group> volume=-2 <region> sample=y.wav\n\
             <master> <region> sample=z.wav",
        );
        let r = &p.regions;
        assert_eq!(
            (r[0].tune, r[0].transpose, r[0].volume, r[0].lovel),
            (0, 0, 0.0, 10)
        );
        assert_eq!((r[1].hivel, r[1].volume), (90, -2.0));
        assert_eq!((r[2].hivel, r[2].volume, r[2].lovel), (127, 0.0, 10));
    }

    #[test]
    fn region_level_lokey_should_override_inherited_key() {
        let p = parse_str("<group> key=48\n<region> sample=s.wav hikey=50");
        let r = &p.regions[0];
        assert_eq!((r.lokey, r.hikey, r.pitch_keycenter), (48, 50, 48));
    }

    #[test]
    fn pitch_keycenter_should_default_to_60_without_key() {
        let p = parse_str("<region> sample=s.wav lokey=30 hikey=40");
        assert_eq!(p.regions[0].pitch_keycenter, 60);
    }

    #[test]
    fn control_should_apply_default_path_and_note_offsets() {
        let p = parse_str(
            "<control> default_path=samples\\piano\\ note_offset=1 octave_offset=-1\n\
             <region> sample=C4.wav key=60",
        );
        let r = &p.regions[0];
        assert_eq!(r.sample, "samples/piano/C4.wav");
        // incoming n is played as n + 1 - 12, so key 60 answers incoming 71.
        assert_eq!((r.lokey, r.hikey, r.pitch_keycenter), (71, 71, 71));
    }

    #[test]
    fn defines_should_substitute_longest_name_and_includes_should_load_text() {
        let mut loader = |path: &str| -> Option<String> {
            match path {
                "inc/common.sfzh" => Some("#define $VEL 90\n<group> hivel=$VEL".to_string()),
                _ => None,
            }
        };
        let p = parse(
            "#define $KEY 36\n#define $KEY2 38\n#include \"inc/common.sfzh\"\n\
             <region> sample=kick.wav key=$KEY\n\
             <region> sample=snare.wav key=$KEY2\n\
             #include \"missing.sfzh\"\n\
             <region> sample=x.wav key=$NOPE",
            &mut loader,
        );
        assert_eq!(p.regions[0].lokey, 36);
        assert_eq!(p.regions[0].hivel, 90);
        assert_eq!(p.regions[1].lokey, 38);
        assert!(p
            .warnings
            .contains(&"#include não encontrado no pack: missing.sfzh".to_string()));
        assert!(p
            .warnings
            .contains(&"variável não definida: $NOPE".to_string()));
    }

    #[test]
    fn k_way_self_include_should_stop_at_the_expansion_budget() {
        // Ten includes of itself per level: 10^8 expansions without a budget.
        let body = "#include \"self.sfz\"\n".repeat(10) + "<region> sample=a.wav key=60\n";
        let mut loads = 0usize;
        let mut loader = |_: &str| {
            loads += 1;
            Some(body.clone())
        };
        let started = std::time::Instant::now();
        let p = parse(&body, &mut loader);
        assert!(loads <= MAX_INCLUDES, "{loads} loads");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert!(
            p.warnings
                .iter()
                .any(|w| w.starts_with("SFZ grande demais")),
            "{:?}",
            p.warnings
        );
        assert!(!p.regions.is_empty() && p.regions.len() <= MAX_INCLUDES + 1);
    }

    #[test]
    fn oversized_sfz_text_should_be_ignored() {
        let big = format!(
            "<region> sample=a.wav key=60\n// {}",
            "x".repeat(usize::try_from(MAX_SFZ_BYTES).unwrap())
        );
        let p = parse_str(&big);
        assert!(p.regions.is_empty());
        assert!(p.warnings.iter().any(|w| w.contains("acima de 4 MB")));
        // An oversized include stops the expansion as well.
        let mut loader = |_: &str| Some(big.clone());
        let p = parse(
            "#include \"big.sfzh\"\n<region> sample=b.wav key=61",
            &mut loader,
        );
        assert!(p.warnings.iter().any(|w| w.contains("acima de 4 MB")));
        assert!(
            p.regions.is_empty(),
            "budget exhausted: nothing more is parsed"
        );
    }

    #[test]
    fn include_cycles_should_stop_at_max_depth() {
        let mut loader = |_: &str| Some("#include \"self.sfz\"\n".to_string());
        let p = parse("#include \"self.sfz\"\n<region> sample=a.wav", &mut loader);
        assert_eq!(p.regions.len(), 1);
        assert!(p.warnings.iter().any(|w| w.contains("aninhado demais")));
    }

    #[test]
    fn comments_should_be_ignored_everywhere() {
        let p = parse_str(
            "// header comment <region> sample=no.wav\n\
             <region> /* inline\n block <region> sample=no2.wav */ sample=yes.wav // trailing key=1\n\
             key=c4",
        );
        assert_eq!(p.regions.len(), 1, "{:?}", p);
        assert_eq!(p.regions[0].sample, "yes.wav");
        assert_eq!(p.regions[0].lokey, 60);
    }

    #[test]
    fn sample_paths_should_keep_spaces_and_stop_at_next_opcode() {
        let p = parse_str(
            "<region> sample=Grand Piano/C 4 soft.wav lokey=60 hikey=62\n\
             <region> sample=\"Quoted Dir/A#3 v1.flac\" key=a#3\n\
             <region>sample=..\\Up\\x.wav<region> sample=tab\tname.wav",
        );
        assert_eq!(p.regions[0].sample, "Grand Piano/C 4 soft.wav");
        assert_eq!((p.regions[0].lokey, p.regions[0].hikey), (60, 62));
        assert_eq!(p.regions[1].sample, "Quoted Dir/A#3 v1.flac");
        assert_eq!(p.regions[1].lokey, 58);
        assert_eq!(p.regions[2].sample, "../Up/x.wav");
        assert_eq!(p.regions[3].sample, "tab\tname.wav");
    }

    #[test]
    fn unknown_opcodes_and_headers_should_warn_once() {
        let p = parse_str(
            "<global> ampeg_release=1 amp_velcurve_1=0 amp_velcurve_127=1\n\
             <curve> v000=0 v127=1\n\
             <region> sample=a.wav ampeg_release=2\n<region> sample=b.wav ampeg_release=3",
        );
        assert_eq!(p.regions.len(), 2);
        assert_eq!(
            p.warnings,
            vec![
                "opcode ignorado: ampeg_release".to_string(),
                "opcode ignorado: amp_velcurve_N".to_string(),
                "cabeçalho ignorado: <curve>".to_string(),
            ]
        );
    }

    #[test]
    fn keyswitches_should_keep_default_articulation() {
        let p = parse_str(
            "<global> sw_lokey=24 sw_hikey=26 sw_default=25\n\
             <group> sw_last=24 <region> sample=a.wav key=60\n\
             <group> sw_last=25 <region> sample=b.wav key=60\n\
             <group> sw_last=26 <region> sample=c.wav key=60",
        );
        let samples: Vec<_> = p.regions.iter().map(|r| r.sample.as_str()).collect();
        assert_eq!(samples, vec!["b.wav"]);
        assert!(p.warnings.iter().any(|w| w.starts_with("2 regiões")));
        // Without sw_default the lowest keyswitch wins.
        let p = parse_str(
            "<group> sw_last=d1 <region> sample=b.wav\n<group> sw_last=c1 <region> sample=a.wav",
        );
        assert_eq!(p.regions.len(), 1);
        assert_eq!(p.regions[0].sample, "a.wav");
    }

    #[test]
    fn channel_and_release_regions_should_be_filtered() {
        let p = parse_str(
            "<master> lochan=1 hichan=1 <region> sample=one.wav\n\
             <master> lochan=2 hichan=7 <region> sample=two.wav\n\
             <master> <region> sample=rel.wav trigger=release\n\
             <region> sample=ok.wav trigger=attack\n\
             <region> lokey=-1 hikey=-1 sample=cc.wav\n\
             <region> key=60",
        );
        let samples: Vec<_> = p.regions.iter().map(|r| r.sample.as_str()).collect();
        assert_eq!(samples, vec!["one.wav", "ok.wav"]);
        assert_eq!(p.warnings.len(), 4, "{:?}", p.warnings);
    }

    #[test]
    fn invalid_values_should_warn_and_use_defaults() {
        let p = parse_str("<region> sample=a.wav lokey=zz hivel=loud volume=x tune=3.6");
        let r = &p.regions[0];
        assert_eq!((r.lokey, r.hivel, r.volume, r.tune), (0, 127, 0.0, 4));
        assert_eq!(p.warnings.len(), 3, "{:?}", p.warnings);
    }

    #[test]
    fn rand_and_loop_opcodes_should_be_parsed_with_defaults() {
        let p = parse_str(
            "<group> loop_mode=one_shot <region> sample=a.wav lorand=0.25 hirand=0.5\n\
             <group> <region> sample=b.wav loopstart=100 loopend=2000\n\
             <region> sample=c.wav loop_start=5 loop_end=10 loop_mode=no_loop\n\
             <region> sample=d.wav\n\
             <region> sample=e.wav loopmode=sideways",
        );
        let r = &p.regions;
        assert_eq!(
            (r[0].rand_lo, r[0].rand_hi, r[0].loop_mode),
            (0.25, 0.5, "one_shot")
        );
        assert_eq!((r[1].rand_lo, r[1].rand_hi), (0.0, 1.0));
        assert_eq!(
            (r[1].loop_mode, r[1].loop_start, r[1].loop_end),
            ("loop_continuous", Some(100), Some(2000))
        );
        assert_eq!((r[2].loop_mode, r[2].loop_start), ("no_loop", Some(5)));
        assert_eq!(
            (r[3].loop_mode, r[3].loop_start, r[3].loop_end),
            ("no_loop", None, None)
        );
        assert_eq!(r[4].loop_mode, "no_loop");
        assert_eq!(
            p.warnings,
            vec!["valor inválido: loop_mode=sideways".to_string()]
        );
    }

    #[test]
    fn seq_opcodes_should_be_accepted() {
        let p = parse_str("<group> seq_length=3 <region> sample=a.wav seq_position=2");
        assert_eq!((p.regions[0].seq_position, p.regions[0].seq_length), (2, 3));
        assert!(p.warnings.is_empty());
    }

    #[test]
    fn join_in_pack_should_normalise_and_refuse_escapes() {
        assert_eq!(
            join_in_pack("Pack/sfz", "./../samples/./a.wav").as_deref(),
            Some("Pack/samples/a.wav")
        );
        assert_eq!(
            join_in_pack("Pack", "samples\\B.flac").as_deref(),
            Some("Pack/samples/B.flac")
        );
        assert_eq!(join_in_pack("", "a.wav").as_deref(), Some("a.wav"));
        assert_eq!(join_in_pack("Pack", "../../etc/passwd"), None);
        assert_eq!(join_in_pack("Pack", "/etc/passwd"), None);
        assert_eq!(join_in_pack("Pack", "C:\\samples\\a.wav"), None);
        assert_eq!(join_in_pack("Pack", ".."), None);
        assert_eq!(dir_of("a/b/c.sfz"), "a/b");
        assert_eq!(dir_of("c.sfz"), "");
    }

    #[test]
    fn warnings_should_cap_repetitive_kinds() {
        let mut w = Warnings::default();
        for i in 0..25 {
            w.push_kind("sample ausente", format!("sample ausente: {i}"));
        }
        w.push("outro");
        let list = w.finish();
        assert_eq!(list.len(), MAX_WARNINGS_PER_KIND + 2);
        assert_eq!(list.last().unwrap(), "… e mais 5 avisos: sample ausente");
    }
}
