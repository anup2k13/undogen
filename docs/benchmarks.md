# Benchmark: analyze on public API descriptions

undogen 0.3.0, 2026-12-20. Regenerate with `npx tsx scripts/benchmark.ts --out docs/benchmarks.md`.

| API | Operations | Writes | Reversible | Compensable | Irreversible (gated) | Unknown | Undo derived | Spec warnings | Time | Notes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| GitHub REST | 1307 | 632 | 366 | 47 | 137 | 82 | 65% | 1 | 2.0s |  |
| Stripe | 612 | 339 | 111 | 27 | 135 | 66 | 41% | 1 | 1.0s | POST-for-update style |
| Twilio Api v2010 | 197 | 94 | 42 | 22 | 18 | 12 | 68% | 0 | 1.0s | form-encoded bodies |
| Asana | 311 | 171 | 109 | 22 | 11 | 29 | 77% | 0 | 0.9s |  |
| DigitalOcean | 1014 | 500 | 214 | 77 | 98 | 111 | 58% | 6 | 192.4s | hundreds of external $ref files |
| Slack Web | 174 | 94 | 27 | 3 | 11 | 53 | 32% | 0 | 0.8s | Swagger 2.0, RPC style |
| Kubernetes | 1163 | 586 | 371 | 89 | 114 | 12 | 78% | 1 | 0.8s | Swagger 2.0 |

**Undo derived** is the share of write operations that get a compiled inverse with no hand-written code. 
These are hypotheses: only `undogen verify` against a sandbox shows whether an inverse works. 
The confidence scores in each plan are heuristic and not calibrated; calibrating them needs verify results across many APIs.
