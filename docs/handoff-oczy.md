# Przekazanie: oczy Sniffera (stan 2026-11-17)

Kontekst dla nowej sesji Claude Code w tym repo.

## Co jest zrobione
- Blender (`~/Documents/Sniffer/sniffer/work/`):
  - `sniffer_09_eyes_b.blend` — plik roboczy z bibliotekami skryptów (teksty `lids_lib.py`, `lid_tab2.json` itd.). Tu wracać przy zmianach modelu.
  - `sniffer_09_final.blend` — czysta scena do eksportu.
  - Eksport: przesunięcie całości o +1 m w Z (armatura `data.transform`, siatki `data.transform(..., shape_keys=True)`), zaznaczenie `Armature, Sniffer, EyeLeft, EyeRight, EyeLids`, `export_morph_normal=False`, lite = JPEG q85, potem `revert_mainfile`.
- Powieki wydzielone jako siatka `EyeLids` (bez morph targets, 100% kość `Head`). Klucze `eyeBlink*`, `eyeSquint*`, `eyeLook*` są puste, `eyeWide*` rusza tylko skórę nad okiem.
- Kształt otworu oka wygładzony i symetryczny.
- W repo: `public/models/sniffer_avatar_v9_lite.glb`, `public/models/sniffer_lids.json`, `docs/sniffer-lids-format.md` (format danych, wzory, kodowanie UV `uv1`). Nic nie jest zacommitowane.

## Co dalej: `web/src/eyes.ts`
Pełny opis w `docs/sniffer-lids-format.md`. Skrót decyzji:
1. Wrapper na `head.updateMorphTargets` (jak obecna korekta mrugnięcia w `main.ts`), po oryginale czytamy `head.mtAvatar[...].applied`.
2. Gałki (`LeftEye`/`RightEye`, rest = patrzą w +Z w układzie `Head`): cel = punkt 1–2 m za kamerą + odchylenie z `eyeLook*` / `eyesRotateX/Y`, żeby zostało odwracanie wzroku z TalkingHead (idle, mowa, `eyeContact`, przyszłe stany „myślenie”/„słuchanie”). Limity ±30° / ±20°, wygładzanie.
3. Powieki tylko z: pionowego kąta gałki (`up_follow` 0,6, `lo_follow` 0,3) + `eyeBlink`, `eyeSquint`, `eyeWide`. Mrugnięcie interpolowane na końcu, więc zawsze domyka. Normalne promieniowe, `frustumCulled = false`.
4. Usunąć starą korektę mrugnięcia z `main.ts`, przełączyć `MODEL_URL` na `models/sniffer_avatar_v9_lite.glb`.
5. Testy w `?dev`: suwaki blink/squint/wide/look, obroty głowy; dostroić `up_follow`, `lo_follow`, limity.

## Uwagi
- Bez kodu z `eyes.ts` model v9 nie mruga (powieki stoją w miejscu).
- Plany całego projektu: projekt „Sniffer” na claude.ai (`plan-oczy.md`, `plan-blender-mcp.md`, `plan-dzialania-awatar-3d.md`).
