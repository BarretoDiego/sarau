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
        self.pair_with(device, "{}").await
    }

    /// Pairing with an explicit approval body (e.g. `{"role":"friend"}`).
    async fn pair_with(&self, device: &str, approval: &'static str) -> (String, String) {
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
                    .body(Body::from(approval))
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

// ---------------------------------------------------------------------------------------------
// Instruments (docs/instrument-zones.md §1)

fn tone(freq: f32, secs: f32) -> Vec<u8> {
    let n = (SAMPLE_RATE as f32 * secs) as usize;
    let samples: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f32 / SAMPLE_RATE as f32;
            0.5 * (std::f32::consts::TAU * freq * t).sin() * (1.0 - t / secs)
        })
        .collect();
    wav_mono_16(&samples, SAMPLE_RATE)
}

fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut buf);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, bytes) in files {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(bytes).unwrap();
        }
        zw.finish().unwrap();
    }
    buf.into_inner()
}

const PIANO_SFZ: &str = "// Test piano\n\
<control>\ndefault_path=samples\\\n\
#define $SOFT 64\n\
<global> ampeg_release=0.4\n\
<group> lovel=1 hivel=$SOFT volume=-3\n\
<region> sample=C4 soft.WAV lokey=c4 hikey=d4 pitch_keycenter=c4\n\
<region> sample=D4.wav key=e4 tune=-10 transpose=1 loop_start=100 loop_end=4000\n\
<group> lovel=65 hivel=127\n\
<region> sample=C4 soft.WAV key=60\n\
<region> sample=../../../etc/passwd key=70\n";

async fn import_zip(
    h: &Harness,
    token: &str,
    files: &[(&str, &[u8])],
    fields: &[(&str, &str)],
) -> Value {
    let zip = zip_of(files);
    let r = h.upload(token, &[("pack.zip", &zip)], fields).await;
    assert_eq!(
        r.status,
        StatusCode::ACCEPTED,
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let report = r.json();
    h.wait_import(token, report["importId"].as_str().unwrap())
        .await;
    report
}

fn item_id_for(report: &Value, path: &str) -> String {
    report["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["path"] == path)
        .unwrap_or_else(|| panic!("{path} not in {report}"))["itemId"]
        .as_str()
        .unwrap()
        .to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn instruments_should_resolve_sfz_zones_from_an_imported_pack() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    let c4 = tone(261.63, 0.4);
    let d4 = tone(293.66, 0.3);
    let report = import_zip(
        &h,
        &token,
        &[
            ("Piano Teste/Piano Teste.sfz", PIANO_SFZ.as_bytes()),
            ("Piano Teste/Samples/C4 soft.wav", &c4),
            ("Piano Teste/Samples/D4.wav", &d4),
        ],
        &[
            ("pack", "Piano Teste"),
            ("license", "cc0"),
            ("tags", "teclas"),
        ],
    )
    .await;
    let inst_id = item_id_for(&report, "Piano Teste/Piano Teste.sfz");
    let c4_id = item_id_for(&report, "Piano Teste/Samples/C4 soft.wav");

    let list = h
        .call(Method::GET, "/v1/instruments", Some(&token), None)
        .await;
    assert_eq!(list.status, StatusCode::OK);
    let list = list.json();
    let all = list["instruments"].as_array().unwrap();
    assert_eq!(all.len(), 1, "{list}");
    let i = &all[0];
    assert_eq!(i["itemId"], inst_id.as_str());
    assert_eq!(i["name"], "Piano Teste");
    assert_eq!(i["packName"], "Piano Teste");
    assert_eq!(i["packId"], report["packId"]);
    assert_eq!(i["family"], "keys");
    assert_eq!(i["zoneCount"], 3);
    assert_eq!(i["keyRange"], json!([60, 64]));
    assert_eq!(i["velocityLayers"], 2);
    assert_eq!(i["totalBytes"], (c4.len() + d4.len()) as u64);
    assert_eq!(i["license"], "CC0-1.0");
    assert!(i["attribution"].is_null());

    let r = h
        .call(
            Method::GET,
            &format!("/v1/items/{inst_id}/instrument"),
            Some(&token),
            None,
        )
        .await;
    assert_eq!(
        r.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let body = r.json();
    assert_eq!(body["itemId"], inst_id.as_str());
    assert_eq!(body["family"], "keys");
    assert_eq!(body["packId"], report["packId"]);
    let zones = body["zones"].as_array().unwrap();
    assert_eq!(zones.len(), 3, "{body}");
    assert_eq!(
        zones[0],
        json!({
            "itemId": c4_id, "sha256": sha_hex(&c4), "bytes": c4.len(), "container": "wav",
            "lokey": 60, "hikey": 62, "rootKey": 60, "lovel": 1, "hivel": 64,
            "tuneCents": 0, "gainDb": -3.0, "seqPosition": 1, "seqLength": 1,
            "randLo": 0.0, "randHi": 1.0, "loopMode": "no_loop", "loopStart": null,
            "loopEnd": null, "piece": null
        })
    );
    assert_eq!(zones[1]["sha256"], sha_hex(&d4).as_str());
    assert_eq!(
        (
            &zones[1]["loopMode"],
            &zones[1]["loopStart"],
            &zones[1]["loopEnd"]
        ),
        (&json!("loop_continuous"), &json!(100), &json!(4000))
    );
    assert_eq!(
        (
            zones[1]["lokey"].as_u64(),
            zones[1]["rootKey"].as_u64(),
            zones[1]["tuneCents"].as_i64()
        ),
        (Some(64), Some(64), Some(90))
    );
    assert_eq!(
        (zones[2]["lovel"].as_u64(), zones[2]["gainDb"].as_f64()),
        (Some(65), Some(0.0))
    );
    let warnings: Vec<&str> = body["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        warnings.contains(&"opcode ignorado: ampeg_release"),
        "{warnings:?}"
    );
    assert!(
        warnings
            .iter()
            .any(|w| w.starts_with("caminho fora do pack ignorado: samples/../../../etc/passwd")),
        "{warnings:?}"
    );

    // Each zone blob downloads with the bearer token.
    let blob = h
        .call(
            Method::GET,
            &format!("/v1/blobs/{}", sha_hex(&c4)),
            Some(&token),
            None,
        )
        .await;
    assert_eq!(blob.status, StatusCode::OK);
    assert_eq!(blob.body, c4);

    // Cached result is identical.
    let again = h
        .call(
            Method::GET,
            &format!("/v1/items/{inst_id}/instrument"),
            Some(&token),
            None,
        )
        .await;
    assert_eq!(again.json(), body);

    // Non-instruments and unknown ids are 404.
    for id in [c4_id.as_str(), "itm_missing"] {
        let r = h
            .call(
                Method::GET,
                &format!("/v1/items/{id}/instrument"),
                Some(&token),
                None,
            )
            .await;
        assert_eq!(r.status, StatusCode::NOT_FOUND, "{id}");
    }

    // Auth like every /v1 route.
    for uri in [
        "/v1/instruments".to_string(),
        format!("/v1/items/{inst_id}/instrument"),
    ] {
        let r = h.call(Method::GET, &uri, None, None).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{uri}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn instrument_fingerprint_should_change_when_the_pack_changes() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    let a = tone(440.0, 0.2);
    let sfz =
        b"<region> sample=a.wav lokey=0 hikey=127 pitch_keycenter=a4\n<region> sample=b.wav key=20";
    let report = import_zip(
        &h,
        &token,
        &[("Piano/p.sfz", sfz), ("Piano/a.wav", &a)],
        &[("pack", "Piano Fingerprint"), ("license", "cc0")],
    )
    .await;
    let inst_id = item_id_for(&report, "Piano/p.sfz");
    let fingerprints = || async {
        let list = h
            .call(Method::GET, "/v1/instruments", Some(&token), None)
            .await
            .json();
        let item = h
            .call(
                Method::GET,
                &format!("/v1/items/{inst_id}/instrument"),
                Some(&token),
                None,
            )
            .await
            .json();
        let listed = list["instruments"][0]["fingerprint"]
            .as_str()
            .unwrap_or_else(|| panic!("{list}"))
            .to_string();
        let zones = item["fingerprint"]
            .as_str()
            .unwrap_or_else(|| panic!("{item}"))
            .to_string();
        assert_eq!(listed, zones, "both endpoints agree");
        (zones, item["zones"].as_array().map_or(0, Vec::len))
    };
    let (first, zones) = fingerprints().await;
    assert_eq!(first.len(), 64);
    assert!(first.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(zones, 1);
    assert_eq!(
        fingerprints().await.0,
        first,
        "stable while nothing changes"
    );

    // A sample the SFZ was missing arrives in the same pack: new zones, new fingerprint.
    let b = tone(220.0, 0.2);
    import_zip(
        &h,
        &token,
        &[("Piano/b.wav", &b)],
        &[("packId", report["packId"].as_str().unwrap())],
    )
    .await;
    let (second, zones) = fingerprints().await;
    assert_eq!(zones, 2);
    assert_ne!(second, first);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sfz_without_resolvable_regions_should_be_422_until_its_samples_arrive() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    let sfz = "<region> key=36 sample=kick.wav lorand=0 hirand=0.5 loop_mode=one_shot\n\
               <region> key=38 sample=../../etc/passwd";
    let report = import_zip(
        &h,
        &token,
        &[("Kit/kit.sfz", sfz.as_bytes())],
        &[("pack", "Bateria Teste"), ("license", "cc0")],
    )
    .await;
    let inst_id = item_id_for(&report, "Kit/kit.sfz");
    let r = h
        .call(
            Method::GET,
            &format!("/v1/items/{inst_id}/instrument"),
            Some(&token),
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::UNPROCESSABLE_ENTITY);
    let err = r.json();
    assert_eq!(err["error"], "no_zones");
    let warnings = err["warnings"].to_string();
    assert!(
        warnings.contains("sample ausente no pack: Kit/kick.wav"),
        "{err}"
    );
    assert!(
        warnings.contains("caminho fora do pack ignorado: ../../etc/passwd"),
        "{err}"
    );
    let list = h
        .call(Method::GET, "/v1/instruments", Some(&token), None)
        .await
        .json();
    assert!(list["instruments"].as_array().unwrap().is_empty());

    // Adding the sample to the same pack changes the pack fingerprint: the cache refreshes.
    let kick = wav_mono_16(&kick(), SAMPLE_RATE);
    import_zip(
        &h,
        &token,
        &[("Kit/kick.wav", &kick)],
        &[("packId", report["packId"].as_str().unwrap())],
    )
    .await;
    let r = h
        .call(
            Method::GET,
            &format!("/v1/items/{inst_id}/instrument"),
            Some(&token),
            None,
        )
        .await;
    assert_eq!(
        r.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let body = r.json();
    assert_eq!(body["family"], "drums");
    assert_eq!(body["zones"].as_array().unwrap().len(), 1);
    assert_eq!(body["zones"][0]["lokey"], 36);
    assert_eq!(body["zones"][0]["piece"], "kick");
    assert_eq!(body["zones"][0]["randHi"], 0.5);
    assert_eq!(body["zones"][0]["loopMode"], "one_shot");
    let list = h
        .call(Method::GET, "/v1/instruments", Some(&token), None)
        .await
        .json();
    assert_eq!(list["instruments"][0]["zoneCount"], 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn friends_should_only_see_instruments_of_shareable_packs() {
    let h = harness().await;
    let (owner, _) = h.pair("Mac").await;
    let (friend, _) = h.pair_with("Amigo", r#"{"role":"friend"}"#).await;
    let me = h
        .call(Method::GET, "/v1/me", Some(&friend), None)
        .await
        .json();
    assert_eq!(me["role"], "friend", "{me}");
    let wav = tone(440.0, 0.2);
    let sfz = b"<region> sample=a.wav lokey=0 hikey=127 pitch_keycenter=a4";
    let private = import_zip(
        &h,
        &owner,
        &[("Priv/p.sfz", sfz), ("Priv/a.wav", &wav)],
        &[("pack", "Sopros Privado"), ("license", "cc0")],
    )
    .await;
    let shared = import_zip(
        &h,
        &owner,
        &[("Pub/p.sfz", sfz), ("Pub/a.wav", &wav)],
        &[
            ("pack", "Harpa Compartilhada"),
            ("license", "cc-by"),
            ("attribution", "Autor X"),
            ("shareWithFriends", "1"),
        ],
    )
    .await;
    let owner_list = h
        .call(Method::GET, "/v1/instruments", Some(&owner), None)
        .await
        .json();
    assert_eq!(
        owner_list["instruments"].as_array().unwrap().len(),
        2,
        "{owner_list}"
    );
    let friend_list = h
        .call(Method::GET, "/v1/instruments", Some(&friend), None)
        .await
        .json();
    let visible = friend_list["instruments"].as_array().unwrap();
    assert_eq!(visible.len(), 1, "{friend_list}");
    assert_eq!(visible[0]["family"], "strings");
    assert_eq!(visible[0]["license"], "CC-BY");
    assert_eq!(visible[0]["attribution"], "Autor X");
    assert_eq!(visible[0]["keyRange"], json!([0, 127]));
    let hidden = item_id_for(&private, "Priv/p.sfz");
    let r = h
        .call(
            Method::GET,
            &format!("/v1/items/{hidden}/instrument"),
            Some(&friend),
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let open = item_id_for(&shared, "Pub/p.sfz");
    let r = h
        .call(
            Method::GET,
            &format!("/v1/items/{open}/instrument"),
            Some(&friend),
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["zones"][0]["rootKey"], 69);
}

/// An analysed item: `(path, type, duration_ms, bpm, bpm_conf, tonic, scale, camelot, key_conf)`.
type Seed = (
    &'static str,
    &'static str,
    i64,
    f64,
    f64,
    &'static str,
    &'static str,
    &'static str,
    f64,
);

/// Seeds analysed items straight into the catalogue.
async fn seed_analysed(h: &Harness, rows: &'static [Seed]) {
    h.state
        .db
        .call(move |c| {
            let pack = sarau_server::catalog::ensure_pack(
                c,
                &sarau_server::catalog::PackMeta {
                    name: "Seeded".into(),
                    author: None,
                    license: "cc0".into(),
                    attribution: None,
                    share_with_friends: true,
                },
                "owner",
            )?;
            for (n, (path, kind, dur, bpm, bpm_conf, tonic, scale, camelot, key_conf)) in rows.iter().enumerate() {
                let (id, _) = sarau_server::catalog::upsert_item(
                    c,
                    &pack,
                    &sarau_server::catalog::NewItem {
                        path: (*path).to_string(),
                        sha256: format!("{n:064x}"),
                        size: 1000,
                        class: sarau_server::catalog::Classified {
                            item_type: kind,
                            audio: true,
                            warnings: vec![],
                        },
                        tags: vec![],
                    },
                    None,
                )?;
                c.execute("DELETE FROM jobs WHERE item_id = ?1", [&id])?;
                c.execute(
                    "UPDATE items SET analysis_status = 'done', duration_ms = ?2, bpm = ?3, bpm_confidence = ?4,
                     key_tonic = ?5, key_scale = ?6, key_camelot = ?7, key_confidence = ?8 WHERE id = ?1",
                    rusqlite::params![id, dur, bpm, bpm_conf, tonic, scale, camelot, key_conf],
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();
}

const SEEDED: &[Seed] = &[
    (
        "Loops/House 124 BPM.wav",
        "loop",
        3_900,
        124.0,
        0.886,
        "A",
        "minor",
        "8A",
        0.8,
    ),
    (
        "Loops/Pop Rock 120 BPM.wav",
        "loop",
        4_000,
        120.0,
        0.907,
        "E",
        "major",
        "12B",
        0.46,
    ),
    (
        "Loops/Breakbeat 108.wav",
        "loop",
        8_900,
        108.0,
        0.748,
        "A",
        "minor",
        "8A",
        0.3,
    ),
    (
        "Ambience/AMBLake_LakeShore_LOOP_01.wav",
        "loop",
        45_000,
        115.6,
        0.0,
        "A",
        "minor",
        "1A",
        0.578,
    ),
    (
        "Piano/INSPiano_Vel01_A0_01.wav",
        "sample",
        9_200,
        180.0,
        0.0,
        "A",
        "major",
        "11B",
        0.932,
    ),
    (
        "Drums/Kick 120.wav",
        "sample",
        400,
        120.0,
        0.0,
        "C",
        "major",
        "8B",
        0.95,
    ),
];

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn search_should_hide_unreliable_bpm_and_key_and_count_types_per_query() {
    let h = harness().await;
    let (token, _) = h.pair("Mac").await;
    seed_analysed(&h, SEEDED).await;
    let get = |uri: String| {
        let (h, token) = (&h, token.clone());
        async move {
            let r = h.call(Method::GET, &uri, Some(&token), None).await;
            assert_eq!(
                r.status,
                StatusCode::OK,
                "{}",
                String::from_utf8_lossy(&r.body)
            );
            r.json()
        }
    };
    let names = |body: &Value| -> Vec<String> {
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["name"].as_str().unwrap().to_string())
            .collect()
    };

    // Ambience loop and piano note: no BPM nor key; confidences still visible.
    let all = get("/v1/items?sort=name".into()).await;
    let by_name = |name: &str| {
        all["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["name"] == name)
            .cloned()
            .unwrap()
    };
    let lake = by_name("AMBLake_LakeShore_LOOP_01");
    assert_eq!(lake["analysis"]["bpm"], Value::Null);
    assert_eq!(lake["analysis"]["camelot"], Value::Null);
    assert_eq!(lake["analysis"]["bpmConfidence"], 0.0);
    let piano = by_name("INSPiano_Vel01_A0_01");
    assert_eq!(piano["analysis"]["bpm"], Value::Null);
    assert_eq!(
        piano["analysis"]["camelot"], "11B",
        "long pitched sample keeps a confident key"
    );
    let kick = by_name("Kick 120");
    assert_eq!(
        kick["analysis"]["camelot"],
        Value::Null,
        "one-shots have no key"
    );
    let house = by_name("House 124 BPM");
    assert_eq!(house["analysis"]["bpm"], 124.0);
    assert_eq!(house["analysis"]["key"], "A");
    assert_eq!(by_name("Pop Rock 120 BPM")["analysis"]["key"], Value::Null);
    assert_eq!(all["countsByType"], json!({"loop": 4, "sample": 2}));

    // BPM range filters match only confident values.
    let range = get("/v1/items?bpmMin=110&bpmMax=130".into()).await;
    assert_eq!(names(&range), vec!["House 124 BPM", "Pop Rock 120 BPM"]);
    // Key filter too: the ambience (1A, 0.578) and the drum-loop guess stay out.
    let key = get("/v1/items?key=A&scale=minor".into()).await;
    assert_eq!(names(&key), vec!["House 124 BPM"]);

    // "loop 120": words + lenient tempo (name or BPM ±4 %).
    let loop120 = get("/v1/items?q=loop%20120&type=loop".into()).await;
    assert_eq!(names(&loop120), vec!["House 124 BPM", "Pop Rock 120 BPM"]);
    assert_eq!(loop120["query"]["text"], "loop");
    assert_eq!(loop120["query"]["bpmMin"], 115.2);
    // Counts follow the search, ignoring the type chip.
    let kick120 = get("/v1/items?q=120&type=loop".into()).await;
    assert_eq!(kick120["countsByType"], json!({"loop": 2, "sample": 1}));
    // Explicit "bpm" and ranges are strict (the kick named 120 is out).
    let strict = get("/v1/items?q=120%20bpm".into()).await;
    assert_eq!(names(&strict), vec!["House 124 BPM", "Pop Rock 120 BPM"]);
    let between = get("/v1/items?q=100-110".into()).await;
    assert_eq!(names(&between), vec!["Breakbeat 108"]);
    // Later pages do not recount.
    let second = get("/v1/items?limit=1&cursor=1".into()).await;
    assert!(second.get("countsByType").is_none());
}
