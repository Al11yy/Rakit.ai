# E2E — fake provider, isolated stack

Hasil: **12 PASS, 0 BLOCKED, 0 FAIL**. Tidak ada panggilan berbayar; database asli tidak tersentuh.

> Diperbarui setelah bridge PRD → schema (M-10) mendarat. Temuan #1 di bawah **sudah ditutup**;
> skenario 8 kini menempuh jalur bridge yang sebenarnya, bukan `/revise`.

## Cara menjalankan

```bash
node tools/e2e-fake-stack.mjs       # 3 server terisolasi, lalu Ctrl-C
node tools/e2e-fake-scenarios.mjs   # skenario, di terminal lain
```

## Isolasi (empat lapis)

| Lapis | Normal | E2E | Alasan |
|---|---|---|---|
| Port | 5180/5181/5197 | 5290/5291/5297 | stack dev Anda tetap jalan |
| Database | `apps/orchestrator/.wrangler/state` | `apps/.e2e-fake/d1` | **file berbeda**, bukan salinan |
| Provider | LLM-Kita | `tools/fake-llm.mjs` | lewat `--var LLM_KITA_BASE_URL` |
| API key | dari `.env` | `fake-provider` | key palsu = mustahil ditagih |

`--var` menang atas `[vars]` di `wrangler.toml`, jadi tidak ada file tracked yang diubah.

**Bukti, bukan asumsi:** angka `durationMs=4` pada respons interview (jaringan sungguhan butuh
ratusan ms), dan log fake mencatat `interview -> questions`. Database asli tetap 3 baris dengan
`updated_at` yang sama seperti sebelum run.

## Skenario

| # | Skenario | Hasil | Bukti |
|---|---|---|---|
| 1 | Buat project | PASS | id terdaftar di `GET /projects` |
| 2 | Mulai interview | PASS | `mode=questions`, 2 pertanyaan |
| 3 | Jawab + simpan transcript | PASS | `PUT` per turn, 2 turn |
| 4 | Baca ulang dari DB | PASS | 2 turn kembali dari DB |
| 5 | **Refresh mid-interview** | PASS | state dibangun ulang **hanya dari DB**, lalu interview dilanjutkan |
| 6 | Finalisasi PRD | PASS | `mode=final`, 8 seksi PRD, mermaid 124 char |
| 7 | Simpan PRD ke DB | PASS | `brief` ada setelah baca ulang |
| 8 | **PRD → tables/screens (bridge)** | PASS | `POST /generate` + `brief` + `projectId`: 1 tabel, 3 layar, **id sama**, brief dipertahankan |
| 8b | Skema + PRD bertahan setelah reload | PASS | 1 tabel, 3 layar, brief masih ada di baris yang sama |
| 9 | Generate prompt biasa (non-regresi) | PASS | id baru, `brief` kosong, skema terbentuk |
| 10 | Revisi PRD (non-regresi, M-9) | PASS | id tetap, brief & skema bertahan |
| 11 | Bukti tanpa panggilan berbayar | PASS | 14 panggilan dilayani fake |

Skenario 5 adalah inti permintaan "refresh tidak menghilangkan progres": variabel `turns`
di memori **sengaja tidak dipakai** — semuanya dibaca dari `GET /projects/:id`, persis seperti
setelah reload.

## Dua temuan

**1. Finalisasi PRD tidak menghasilkan skema. — SUDAH DITUTUP (M-10).** Setelah `mode=final`,
`tables=0, screens=0`, dan dulu tidak ada kode yang mengubah `brief` menjadi tabel/layar.
Bridge-nya sekarang ada: `runGenerationFromBrief()` → `POST /generate` dengan `brief` +
`projectId` → `buildBriefGenerationMessage` → `upsertProject` pada id yang sama. Skenario 8/8b
membuktikan satu baris memuat PRD **dan** skema, dan bertahan setelah reload.

Yang **tidak** berubah: `/revise` tetap tree-only, dan PRD tetap mempengaruhi (bukan menentukan)
skema — tipe kolom dan susunan blok masih keputusan model, sesuai `interviewFieldSchema`.

**2. Bentuk wire berbeda dari yang mudah ditebak.** `/interview` mengembalikan
`{ mode: 'final', prd, mermaid }` — bukan `brief`. Yang memasangkannya menjadi `{ prd, mermaid }`
adalah **client** (`asBrief` di `lib/api.ts`). `brief` dan `interview` juga **bersaudara di top
level** `projectSchema` (contract.ts:181), bukan bersarang. Dugaan awal saya salah dan harness
sempat gagal karenanya.

## Perubahan pada kode yang sudah ada

Satu baris, `tools/fake-llm.mjs`: port dibaca dari `process.env.PORT` dengan default **5197**,
supaya perilaku `dev:all` tidak berubah. Tanpa ini harness tidak bisa menjalankan salinan kedua.

## Catatan lingkungan

- `--persist-to` relatif terhadap `apps/orchestrator`, bukan root repo.
- Fake listen di IPv4; workerd me-resolve `localhost` ke `::1` → pakai `127.0.0.1` eksplisit.
- Vite mematok `port: 5180` + `strictPort`, jadi perlu flag `--port` di CLI.
- Shutdown butuh `taskkill /T`; `child.kill()` menyisakan `workerd` yang menahan port.
