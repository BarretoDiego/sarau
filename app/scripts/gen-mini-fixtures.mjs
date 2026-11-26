#!/usr/bin/env node
// Gera os goldens do parser de mini-notação a partir do ssa-pattern (Rust), a fonte de verdade.
// Não altera o crate: cria um projeto Cargo temporário que depende dele por caminho, roda e apaga.
//
//   node scripts/gen-mini-fixtures.mjs            # escreve src/code/fixtures/mini-golden.json
//
// Precisa de `cargo` (offline funciona se as dependências do motor já estiverem no cache).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '..');
const crate = resolve(app, '../engine/crates/ssa-pattern');
const inputs = JSON.parse(readFileSync(join(here, 'mini-cases.json'), 'utf8'));

const dir = mkdtempSync(join(tmpdir(), 'sarau-mini-golden-'));
try {
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'Cargo.toml'), `[package]
name = "mini-golden"
version = "0.0.0"
edition = "2021"
publish = false

[dependencies]
ssa-pattern = { path = ${JSON.stringify(crate)} }
serde_json = "1"

[workspace]
`);
  writeFileSync(join(dir, 'src/main.rs'), `
use ssa_pattern::{parse_mini, print_code, print_mini, to_json, Pattern};
use std::io::Read;
fn main() {
    let mut buf = String::new();
    std::io::stdin().read_to_string(&mut buf).unwrap();
    let cases: Vec<String> = serde_json::from_str(&buf).unwrap();
    let mut out = Vec::new();
    for src in cases {
        match parse_mini(&src) {
            Ok(p) => {
                let doc: serde_json::Value = serde_json::from_str(&to_json(&p).unwrap()).unwrap();
                out.push(serde_json::json!({
                    "src": src,
                    "doc": doc,
                    "printMini": print_mini(&p),
                    "code": print_code(&Pattern::source("s", p.clone())),
                }));
            }
            Err(e) => out.push(serde_json::json!({
                "src": src,
                "error": { "message": e.message, "span": { "start": e.span.start, "end": e.span.end }, "line": e.line, "col": e.col },
            })),
        }
    }
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
`);
  const env = { ...process.env, CARGO_TARGET_DIR: join(dir, 'target') };
  const json = execFileSync('cargo', ['run', '-q', '--offline', '--manifest-path', join(dir, 'Cargo.toml')], {
    input: JSON.stringify(inputs), env, maxBuffer: 32 * 1024 * 1024,
  }).toString();
  const target = join(app, 'src/code/fixtures/mini-golden.json');
  writeFileSync(target, json);
  console.log(`ok: ${inputs.length} casos → ${target}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
