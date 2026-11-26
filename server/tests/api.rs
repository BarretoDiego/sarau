//! End-to-end API tests through `tower::ServiceExt::oneshot` against a temp data dir.

use std::io::Write;
use std::net::SocketAddr;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use sarau_server::app::hub_router;
use sarau_server::config::Config;
use sarau_server::state::{AppState, SharedState};
use sarau_server::synth::{click_loop, kick, wav_mono_16, SAMPLE_RATE};
use sarau_server::worker;
use selfstream_kit::discovery::validate_service_manifest;
use selfstream_kit::pairing::compute_verification_code;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

struct Harness {
    _dir: tempfile::TempDir,
    state: SharedState,
    router: Router,
}

struct Resp {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

async fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(Config::for_data_dir(dir.path().join("sarau"))).unwrap();
    worker::spawn_pool(&state);
    let router = hub_router(&state, vec!["https://sarau.mesh.example.com:8560".into()]).unwrap();
    Harness {
        _dir: dir,
        state,
        router,
    }
}

impl Harness {
    /// Sends a request from loopback without `X-Forwarded-For` (local admin context).
    async fn send(&self, mut req: Request<Body>) -> Resp {
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 50_000))));
        let resp = self.router.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let body = resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec();
        Resp {
            status,
            headers,
            body,
        }
    }

    /// Sends a request as if proxied by `tailscale serve` (remote client).
    async fn send_remote(&self, mut req: Request<Body>) -> Resp {
        req.headers_mut()
            .insert("x-forwarded-for", "100.101.102.103".parse().unwrap());
        self.send(req).await
    }

    async fn call(
        &self,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Resp {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let req = match body {
            Some(v) => b
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(v.to_string()))
                .unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        self.send_remote(req).await
    }

    /// Full Pairing v2 flow: admin secret → claim → code check → approve → poll → ack.
    async fn pair(&self, device: &str) -> (String, String) {
        let secret = self
            .send(
                Request::post("/v1/admin/pair/secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(
            secret.status,
            StatusCode::CREATED,
            "{}",
            String::from_utf8_lossy(&secret.body)
        );
        let secret_json = secret.json();
        let pair = secret_json["secret"].as_str().unwrap().to_string();
        let uri = secret_json["uri"].as_str().unwrap();
        assert!(
            uri.starts_with("sarau://pair?v=2"),
            "QR uses the sarau scheme: {uri}"
        );
        assert!(!uri.contains("token"), "no token in QR");

        let nonce = "0123456789abcdef";
        let claim = self
            .call(
                Method::POST,
                "/v1/pair/claim",
                None,
                Some(json!({"secret": pair, "device": device, "platform": "ios", "nonce": nonce})),
            )
            .await;
        assert_eq!(claim.status, StatusCode::ACCEPTED);
        let claim = claim.json();
        let request_id = claim["requestId"].as_str().unwrap().to_string();
        assert_eq!(
            claim["code"].as_str().unwrap(),
            compute_verification_code(&pair, nonce).unwrap()
        );

        let approve = self
            .send(
                Request::post(format!("/v1/admin/pair/approve/{request_id}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await;
        assert_eq!(approve.status, StatusCode::OK);

        let poll = self
            .send_remote(
                Request::get(format!("/v1/pair/claim/{request_id}"))
                    .header("x-pair-secret", &pair)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .json();
        assert_eq!(poll["status"], "approved");
        let token = poll["token"].as_str().unwrap().to_string();
        let device_id = poll["deviceId"].as_str().unwrap().to_string();
        let ack = self
            .send_remote(
                Request::post(format!("/v1/pair/claim/{request_id}/ack"))
                    .header("x-pair-secret", &pair)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(ack.status, StatusCode::OK);
        (token, device_id)
    }

    async fn upload(&self, token: &str, files: &[(&str, &[u8])], fields: &[(&str, &str)]) -> Resp {
        let boundary = "sarauTestBoundary7MA4YWxkTrZu0gW";
        let mut body = Vec::new();
        for (k, v) in fields {
            write!(
                body,
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
            )
            .unwrap();
        }
        for (name, bytes) in files {
            write!(
                body,
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .unwrap();
            body.extend_from_slice(bytes);
            body.extend_from_slice(b"\r\n");
        }
        write!(body, "--{boundary}--\r\n").unwrap();
        let req = Request::post("/v1/imports")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .unwrap();
        self.send_remote(req).await
    }

    async fn wait_import(&self, token: &str, import_id: &str) -> Value {
        for _ in 0..600 {
            let r = self
                .call(
                    Method::GET,
                    &format!("/v1/imports/{import_id}"),
                    Some(token),
                    None,
                )
                .await;
            let v = r.json();
            if v["status"] == "ready" {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("import {import_id} did not finish");
    }
}

fn sha_hex(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn well_known_manifest_should_pass_kit_validator_without_secrets() {
    let h = harness().await;
    let r = h
        .call(Method::GET, "/.well-known/suite-service.json", None, None)
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let m = r.json();
    assert_eq!(m["app"], "sarau");
    assert_eq!(m["displayName"], "Sarau");
    assert_eq!(m["pairing"]["scheme"], "sarau://pair");
    assert!(m["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("acervo.catalog")));
    assert!(!m["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("acervo.stems")));
    let result = validate_service_manifest(&m);
    assert!(result.valid, "manifest errors: {:?}", result.errors);
    assert!(selfstream_kit::discovery::is_known_app_id("sarau"));
    let raw = String::from_utf8_lossy(&r.body).to_lowercase();
    assert!(!raw.contains("token") && !raw.contains("secret") && !raw.contains("ts.net"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unauthenticated_api_should_return_401() {
    let h = harness().await;
    for uri in [
        "/v1/items",
        "/v1/packs",
        "/v1/me/favorites",
        "/v1/me/projects",
        "/v1/capabilities",
    ] {
        let r = h.call(Method::GET, uri, None, None).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{uri}");
    }
    let r = h
        .call(Method::GET, "/v1/items", Some(&"ab".repeat(32)), None)
        .await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let health = h.call(Method::GET, "/healthz", None, None).await;
    assert_eq!(health.status, StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pairing_should_issue_token_that_authenticates_until_revoked() {
    let h = harness().await;
    let (token, device_id) = h.pair("iPad Test").await;
    let me = h.call(Method::GET, "/v1/pair", Some(&token), None).await;
    assert_eq!(me.status, StatusCode::OK);
    assert_eq!(me.json()["app"], "sarau");
    assert_eq!(me.json()["deviceId"], device_id.as_str());
    assert_eq!(
        h.call(Method::GET, "/v1/items", Some(&token), None)
            .await
            .status,
        StatusCode::OK
    );

    // Tokens are stored only as SHA-256.
    let devices = std::fs::read_to_string(h.state.config.data_dir.join("devices.json")).unwrap();
    assert!(!devices.contains(&token));

    // Remote (proxied) clients cannot use admin routes without an owner token.
    let remote_admin = h.call(Method::GET, "/v1/admin/devices", None, None).await;
    assert_eq!(remote_admin.status, StatusCode::FORBIDDEN);

    let revoke = h
        .send(
            Request::delete(format!("/v1/admin/devices/{device_id}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(revoke.status, StatusCode::OK);
    let after = h.call(Method::GET, "/v1/items", Some(&token), None).await;
    assert_eq!(after.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn importing_a_click_loop_should_catalogue_and_analyse_it() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    let wav = wav_mono_16(&click_loop(120.0, 8), SAMPLE_RATE);
    let r = h
        .upload(
            &token,
            &[("click_loop_120.wav", &wav)],
            &[("pack", "Test Pack"), ("license", "cc0")],
        )
        .await;
    assert_eq!(
        r.status,
        StatusCode::ACCEPTED,
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let report = r.json();
    let item_id = report["items"][0]["itemId"].as_str().unwrap().to_string();
    let import = h
        .wait_import(&token, report["importId"].as_str().unwrap())
        .await;

    let item = h
        .call(
            Method::GET,
            &format!("/v1/items/{item_id}"),
            Some(&token),
            None,
        )
        .await
        .json();
    assert_eq!(item["sha256"], sha_hex(&wav).as_str());
    assert_eq!(item["type"], "loop");
    if sarau_server::analysis::ENABLED {
        assert_eq!(import["jobs"]["done"], 1, "{import}");
        assert_eq!(item["analysis"]["status"], "done", "{item}");
        let bpm = item["analysis"]["bpm"].as_f64().expect("bpm present");
        assert!((bpm - 120.0).abs() < 2.0, "bpm {bpm}");
        let peaks = h
            .call(
                Method::GET,
                &format!("/v1/items/{item_id}/peaks"),
                Some(&token),
                None,
            )
            .await;
        assert_eq!(peaks.status, StatusCode::OK);
        assert!(peaks.json()["overall"].is_array());
        let found = h
            .call(
                Method::GET,
                "/v1/items?type=loop&bpmMin=118&bpmMax=122",
                Some(&token),
                None,
            )
            .await;
        assert_eq!(found.json()["items"].as_array().unwrap().len(), 1);
    } else {
        assert_eq!(item["analysis"]["status"], "skipped");
    }
    let changes = h
        .call(Method::GET, "/v1/changes?since=0", Some(&token), None)
        .await
        .json();
    assert_eq!(changes["items"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn blob_get_should_support_range_and_etag() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    let wav = wav_mono_16(&kick(), SAMPLE_RATE);
    let sha = sha_hex(&wav);
    let r = h
        .upload(&token, &[("kick.wav", &wav)], &[("license", "cc0")])
        .await;
    assert_eq!(r.status, StatusCode::ACCEPTED);

    let full = h
        .call(Method::GET, &format!("/v1/blobs/{sha}"), Some(&token), None)
        .await;
    assert_eq!(full.status, StatusCode::OK);
    assert_eq!(full.body, wav);
    assert_eq!(full.headers[header::ETAG], format!("\"{sha}\"").as_str());
    assert!(full.headers[header::CACHE_CONTROL]
        .to_str()
        .unwrap()
        .contains("immutable"));

    let req = Request::get(format!("/v1/blobs/{sha}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::RANGE, "bytes=10-109")
        .body(Body::empty())
        .unwrap();
    let part = h.send_remote(req).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.body, &wav[10..110]);
    assert_eq!(
        part.headers[header::CONTENT_RANGE],
        format!("bytes 10-109/{}", wav.len()).as_str()
    );

    let req = Request::get(format!("/v1/blobs/{sha}"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::IF_NONE_MATCH, format!("\"{sha}\""))
        .body(Body::empty())
        .unwrap();
    let not_modified = h.send_remote(req).await;
    assert_eq!(not_modified.status, StatusCode::NOT_MODIFIED);
    assert!(not_modified.body.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn user_area_should_upload_blobs_then_detect_conflicts_and_locks() {
    let h = harness().await;
    let (a, _) = h.pair("iPad").await;
    let (b, _) = h.pair("Mac").await;

    let media = b"recorded take".to_vec();
    let sha = sha_hex(&media);
    let missing = h
        .call(
            Method::PUT,
            "/v1/me/projects/song-1",
            Some(&a),
            Some(json!({"body": {}, "blobs": [sha]})),
        )
        .await;
    assert_eq!(missing.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(missing.json()["missing"][0], sha.as_str());

    let head = h
        .call(Method::HEAD, &format!("/v1/blobs/{sha}"), Some(&a), None)
        .await;
    assert_eq!(head.status, StatusCode::NOT_FOUND);
    let bad = h
        .send_remote(
            Request::put(format!("/v1/blobs/{sha}"))
                .header(header::AUTHORIZATION, format!("Bearer {a}"))
                .body(Body::from("tampered"))
                .unwrap(),
        )
        .await;
    assert_eq!(bad.status, StatusCode::UNPROCESSABLE_ENTITY);
    let put = h
        .send_remote(
            Request::put(format!("/v1/blobs/{sha}"))
                .header(header::AUTHORIZATION, format!("Bearer {a}"))
                .body(Body::from(media.clone()))
                .unwrap(),
        )
        .await;
    assert_eq!(put.status, StatusCode::CREATED);
    assert_eq!(
        h.call(Method::HEAD, &format!("/v1/blobs/{sha}"), Some(&a), None)
            .await
            .status,
        StatusCode::OK
    );

    let created = h
        .call(
            Method::PUT,
            "/v1/me/projects/song-1",
            Some(&a),
            Some(json!({"name": "Song 1", "app": "sarau", "body": {"tracks": 1}, "blobs": [sha]})),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED);
    assert_eq!(created.headers[header::ETAG], "\"1\"");

    // Same user on another device sees it (sync across devices).
    let seen = h
        .call(Method::GET, "/v1/me/projects/song-1", Some(&b), None)
        .await;
    assert_eq!(seen.json()["body"]["tracks"], 1);

    let no_precondition = h
        .call(
            Method::PUT,
            "/v1/me/projects/song-1",
            Some(&b),
            Some(json!({"body": {"tracks": 2}})),
        )
        .await;
    assert_eq!(no_precondition.status, StatusCode::PRECONDITION_REQUIRED);

    let put_with = |token: String, rev: &'static str, tracks: i64| {
        let h = &h;
        async move {
            h.send_remote(
                Request::put("/v1/me/projects/song-1")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::IF_MATCH, rev)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"body": {"tracks": tracks}, "blobs": [sha_hex(b"recorded take")]})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
        }
    };
    let ok = put_with(a.clone(), "\"1\"", 2).await;
    assert_eq!(ok.status, StatusCode::OK);
    assert_eq!(ok.json()["rev"], 2);
    let conflict = put_with(b.clone(), "\"1\"", 3).await;
    assert_eq!(conflict.status, StatusCode::CONFLICT);
    assert_eq!(conflict.json()["currentRev"], 2);
    assert_eq!(conflict.json()["current"]["body"]["tracks"], 2);

    let lease = h
        .call(
            Method::POST,
            "/v1/me/projects/song-1/lease",
            Some(&a),
            Some(json!({})),
        )
        .await;
    assert_eq!(lease.status, StatusCode::OK);
    assert_eq!(lease.json()["lease"]["mine"], true);
    let locked = put_with(b.clone(), "\"2\"", 4).await;
    assert_eq!(locked.status, StatusCode::LOCKED);
    let locked_lease = h
        .call(Method::POST, "/v1/me/projects/song-1/lease", Some(&b), None)
        .await;
    assert_eq!(locked_lease.status, StatusCode::LOCKED);
    let mine = put_with(a.clone(), "\"2\"", 4).await;
    assert_eq!(mine.status, StatusCode::OK);

    let release = h
        .call(
            Method::DELETE,
            "/v1/me/projects/song-1/lease",
            Some(&a),
            None,
        )
        .await;
    assert_eq!(release.status, StatusCode::OK);
    assert_eq!(put_with(b.clone(), "\"3\"", 5).await.status, StatusCode::OK);

    let revs = h
        .call(
            Method::GET,
            "/v1/me/projects/song-1/revisions",
            Some(&a),
            None,
        )
        .await
        .json();
    assert_eq!(revs["revisions"].as_array().unwrap().len(), 4);
    let manifest = h
        .call(
            Method::GET,
            "/v1/me/projects/song-1/manifest",
            Some(&a),
            None,
        )
        .await
        .json();
    assert_eq!(manifest["blobs"][0]["present"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn zip_slip_archive_should_be_rejected_without_side_effects() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut buf);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("Drums/kick.wav", opts).unwrap();
        zw.write_all(&wav_mono_16(&kick(), SAMPLE_RATE)).unwrap();
        zw.start_file("../../evil.wav", opts).unwrap();
        zw.write_all(b"RIFF").unwrap();
        zw.finish().unwrap();
    }
    let zip_bytes = buf.into_inner();
    let r = h
        .upload(
            &token,
            &[("evil-pack.zip", &zip_bytes)],
            &[("license", "cc0")],
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["error"], "unsafe_archive_path");
    let packs = h
        .call(Method::GET, "/v1/packs", Some(&token), None)
        .await
        .json();
    assert!(packs["packs"].as_array().unwrap().is_empty());
    assert!(!h
        .state
        .config
        .data_dir
        .parent()
        .unwrap()
        .join("evil.wav")
        .exists());

    // A clean zip of the same pack imports fine.
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut buf);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("Drums/kick.wav", opts).unwrap();
        zw.write_all(&wav_mono_16(&kick(), SAMPLE_RATE)).unwrap();
        zw.start_file("README.txt", opts).unwrap();
        zw.write_all(b"hello").unwrap();
        zw.finish().unwrap();
    }
    let ok = h
        .upload(
            &token,
            &[("good-pack.zip", &buf.into_inner())],
            &[("license", "cc0")],
        )
        .await;
    assert_eq!(ok.status, StatusCode::ACCEPTED);
    assert_eq!(ok.json()["items"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn favorites_and_collections_should_round_trip_across_devices() {
    let h = harness().await;
    let (a, _) = h.pair("iPad").await;
    let (b, _) = h.pair("Mac").await;
    let wav = wav_mono_16(&kick(), SAMPLE_RATE);
    let item = h.upload(&a, &[("kick.wav", &wav)], &[]).await.json()["items"][0]["itemId"]
        .as_str()
        .unwrap()
        .to_string();

    assert_eq!(
        h.call(
            Method::PUT,
            &format!("/v1/me/favorites/{item}"),
            Some(&a),
            None
        )
        .await
        .status,
        StatusCode::OK
    );
    assert_eq!(
        h.call(
            Method::PUT,
            &format!("/v1/me/favorites/{item}"),
            Some(&a),
            None
        )
        .await
        .status,
        StatusCode::OK
    );
    let favs = h
        .call(Method::GET, "/v1/me/favorites", Some(&b), None)
        .await
        .json();
    assert_eq!(favs["favorites"][0]["itemId"], item.as_str());
    let fav_items = h
        .call(Method::GET, "/v1/items?fav=1", Some(&b), None)
        .await
        .json();
    assert_eq!(fav_items["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        h.call(
            Method::DELETE,
            &format!("/v1/me/favorites/{item}"),
            Some(&b),
            None
        )
        .await
        .status,
        StatusCode::OK
    );
    let favs = h
        .call(Method::GET, "/v1/me/favorites", Some(&a), None)
        .await
        .json();
    assert!(favs["favorites"].as_array().unwrap().is_empty());
    assert_eq!(
        h.call(Method::PUT, "/v1/me/favorites/itm_missing", Some(&a), None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    let col = h
        .call(
            Method::POST,
            "/v1/me/collections",
            Some(&a),
            Some(json!({"name": "Kit X"})),
        )
        .await;
    assert_eq!(col.status, StatusCode::CREATED);
    let cid = col.json()["id"].as_str().unwrap().to_string();
    let added = h
        .call(
            Method::PUT,
            &format!("/v1/me/collections/{cid}/items/{item}"),
            Some(&b),
            None,
        )
        .await;
    assert_eq!(added.json()["items"][0]["itemId"], item.as_str());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn vitrola_analysis_cache_should_serve_batches_and_stems_should_be_501() {
    let h = harness().await;
    let (a, _) = h.pair("iPad").await;
    let (b, _) = h.pair("Mac").await;
    let file_sha = "a".repeat(64);
    let put = h
        .call(
            Method::PUT,
            "/v1/vitrola-analysis/song-42",
            Some(&a),
            Some(json!({"fileSha256": file_sha, "analyzerVersion": "ssa-analysis/0.1", "analysis": {"bpm": 124.0}})),
        )
        .await;
    assert_eq!(put.status, StatusCode::CREATED);
    let batch = h
        .call(
            Method::POST,
            "/v1/vitrola-analysis/batch",
            Some(&b),
            Some(json!({"ids": ["song-42", "song-43"], "fileSha256": {"song-42": file_sha}})),
        )
        .await
        .json();
    assert_eq!(batch["results"]["song-42"]["analysis"]["bpm"], 124.0);
    assert_eq!(batch["missing"], json!(["song-43"]));
    let stale = h
        .call(
            Method::POST,
            "/v1/vitrola-analysis/batch",
            Some(&b),
            Some(json!({"ids": ["song-42"], "fileSha256": {"song-42": "b".repeat(64)}})),
        )
        .await
        .json();
    assert_eq!(stale["missing"], json!(["song-42"]));
    let sync = h
        .call(Method::GET, "/v1/vitrola-analysis?since=0", Some(&b), None)
        .await
        .json();
    assert_eq!(sync["entries"].as_array().unwrap().len(), 1);

    let stems = h
        .call(Method::POST, "/v1/jobs/stems", Some(&a), Some(json!({})))
        .await;
    assert_eq!(stems.status, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(stems.json()["capability"], "acervo.stems");
    let caps = h
        .call(Method::GET, "/v1/capabilities", Some(&a), None)
        .await
        .json();
    assert_eq!(caps["capabilities"]["acervo.stems"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn demo_mode_seed_should_create_rights_free_kit() {
    let h = harness().await;
    let n = sarau_server::demo::seed(&h.state).await.unwrap();
    assert_eq!(n, 4);
    assert_eq!(sarau_server::demo::seed(&h.state).await.unwrap(), 0);
    let (token, _) = h.pair("Mac").await;
    let packs = h
        .call(Method::GET, "/v1/packs", Some(&token), None)
        .await
        .json();
    assert_eq!(packs["packs"][0]["name"], "Sarau Demo Kit");
    assert_eq!(packs["packs"][0]["license"]["id"], "cc0");
}
