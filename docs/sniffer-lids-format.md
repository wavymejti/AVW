# Powieki i oczy Sniffera: format danych dla aplikacji

Pliki (w `public/models/`):
- `sniffer_avatar_v10_lite.glb` — model z wydzielonymi powiekami (`EyeLids`); powieki stoją w miejscu, dopóki aplikacja ich nie ustawi.
- `sniffer_lids_v3.json` — parametry powiek i oczu (wersja 3).

Źródło: `Sniffer/sniffer/work/sniffer_10_final.blend` (roboczy z bibliotekami skryptów: `sniffer_10_eyes_c.blend`), eksport z przesunięciem +1 m, bez normalnych w morph targets. Pełna jakość: `Sniffer/sniffer/export/sniffer_avatar_v10.glb`.

> **Wersja 3 (model v10, `sniffer_avatar_v10_lite.glb` + `sniffer_lids_v3.json`).** Zmiany względem v2:
> - krzywa otworu jest osobna dla każdego oka: `eyes.L.table` i `eyes.R.table` (zamiast wspólnego `table`), dopasowana do skóry wokół danego oka; skóra nie jest symetryczna (np. lewe oko ma skórę niżej po wewnętrznej stronie, prawe w zewnętrznym kąciku), więc wspólna tabela chowała powiekę pod skórą w różnych miejscach każdego oka;
> - `rest.up_offset` = −5 (było −6);
> - wszystkie wzory niżej bez zmian, tylko `u`, `l`, `span`, `m` liczone z tabeli danego oka.
> Wzór odtwarza pozycje spoczynkowe z GLB v10 z dokładnością 0,0001 mm; walidator Khronos: 0 błędów.

## Co się zmieniło w GLB względem `sniffer_avatar_lite.glb`

| | stary | v9 |
|---|---|---|
| Siatki | `Sniffer_mesh`, `EyeLeft_mesh`, `EyeRight_mesh` | + `EyeLids` (2442 wierzchołki, 2016 ścian, materiał `model`) |
| Powieki | część `Sniffer_mesh`, ruszane kluczami | osobna siatka bez morph targets, 100% kość `Head` |
| Morph targets | 69 | 69, te same nazwy; `eyeBlink*`, `eyeSquint*`, `eyeLook*` są teraz puste (zero przesunięć), `eyeWide*` rusza tylko skórę nad okiem (do ok. 9 mm) |
| Kształt otworu oka | nierówny, różny L/P | jedna gładka, symetryczna krzywa |
| Rozmiar | 3,1 MB | 2,9 MB |

Walidator Khronos: 0 błędów (ostrzeżenia jak wcześniej + informacja, że materiał nie używa `TEXCOORD_1`, co jest zamierzone).

## Układ współrzędnych

Wszystko w `sniffer_lids.json` jest w przestrzeni geometrii `EyeLids` (bind pose, glTF: Y w górę, przód postaci = +Z, biodra na 1 m). Węzeł `EyeLids` ma transformację jednostkową. Policzone pozycje wpisuje się wprost do `geometry.attributes.position`, a skinning do `Head` przenosi je razem z głową.

Lewe/prawe w sensie postaci (ARKit): `Left` = oko postaci po lewej = **+X** = `eye_index` 0. `eyeBlinkLeft` steruje okiem 0.

Kąty w stopniach, długości w metrach.

## Punkt na kuli oka

Dla oka `E = eyes.L` lub `eyes.R`:

```
P(φ, ψ, r) = E.center + r · ( sin φ · E.A + cos φ · ( cos ψ · E.F + sin ψ · E.U ) )
```

- φ — kąt poziomy kolumny (od osi F w stronę A, A wskazuje na zewnątrz głowy),
- ψ — kąt pionowy (dodatni w górę),
- `E.F` — oś „twarzowa” oka (odchylona o 15° na zewnątrz od przodu), nie kierunek patrzenia.

Gałka ma promień `r_eyeball` = 56 mm. Wierzchołki powiek leżą na `r_lip` = 56,8 mm (krawędź) albo `r_up` = 60,5 mm / `r_lo` = 59,8 mm. Każda pozycja liczona tym wzorem jest więc zawsze poza gałką, niezależnie od kątów.

## Mapa UV `lidparam` (TEXCOORD_1, w three.js `uv1`)

Kolejność wierzchołków w GLB nie jest stała (eksporter dzieli je na szwach UV), dlatego parametry każdego wierzchołka są zapisane w drugiej mapie UV:

```
u        = kolumna (0..36)            → φ = phis[kolumna]
v_blender = eye·1000 + part·100 + row
v_gltf   = 1 − v_blender               (eksporter odwraca v; w JSON: uv.v_flipped = true)
```

Odczyt w aplikacji:

```ts
const uv1 = geom.attributes.uv1;
const col  = Math.round(uv1.getX(i));
const vb   = Math.round(1 - uv1.getY(i));
const eye  = Math.floor(vb / 1000);        // 0 = L (+X), 1 = R
const part = Math.floor((vb % 1000) / 100); // 0 = górna, 1 = dolna
const row  = vb % 100;                       // 0 = krawędź, 1..14 = powierzchnia
```

## Krzywa otworu oka

`table`: wiersze `[φ, u, l]` co 2°, φ od −58 do 94. `u(φ)` to górny, a `l(φ)` dolny brzeg otworu w skórze (kąt ψ). Między wierszami interpolacja liniowa, poza zakresem wartość skrajna. Oba oczy używają tej samej tabeli.

Pomocniczo dla każdej kolumny: `span = u − l`, `m = l + blink.mid_frac · span` (linia zamknięcia oka).

## Krawędzie powiek w klatce (zalecany algorytm)

Wejście na oko: `blink`, `squint`, `wide` (z `head.mtAvatar['eyeBlinkLeft'].applied` itd., dla właściwej strony) i `pitch` — pionowy obrót gałki w stopniach (+ w górę) z waszego look-at. Wartości `eyeLook*` nie wchodzą tu bezpośrednio, tylko przez obrót gałki (jedno źródło ruchu).

Dla każdej kolumny φ:

```
restU  = u + rest.up_offset            // −6°: górna powieka lekko widoczna
restL  = l + rest.lo_offset            // −6°: dolna schowana pod skórą
sqU    = u + poses.squint.up_delta     // u − 9°
sqL    = l + poses.squint.lo_frac·span // l + 0,30·span
wideU  = u + poses.wide.up_delta       // u + 8°

U0 = restU + squint·(sqU − restU) + wide·(wideU − restU) + gaze.up_follow·pitch
L0 = restL + squint·(sqL − restL)                     + gaze.lo_follow·pitch
U0 = clamp(U0, min(m − gap, restU), u + wide.up_delta)
L0 = clamp(L0, l + fold.lo_bottom + 4, max(m + gap, restL))
// min/max: w narożniku wewnętrznym (φ ≈ −56) pozycja spoczynkowa leży już za linią zamknięcia;
// klamra nie może jej przesuwać, bo spoczynek ma dokładnie odpowiadać GLB.

edgeU = lerp(U0, m − blink.gap, blink)   // mrugnięcie zawsze domyka, nawet z wide
edgeL = lerp(L0, m + blink.gap, blink)   // krawędzie zachodzą na siebie o 2·gap
```

`up_follow` = 0,6 i `lo_follow` = 0,3 to wartości startowe do strojenia.

## Pozycje wierzchołków

```
górna (part 0):  fold = u + fold.up_top     (+16°), R = r_up
dolna (part 1):  fold = l + fold.lo_bottom  (−16°), R = r_lo

row 0:        P(φ, edge, r_lip)                          // zaokrąglona krawędź
row k=1..14:  P(φ, edge + (fold − edge)·(k−1)/13, R)
```

Normalne: promieniowe, `n = normalize(P − E.center)`. Po zapisie: `position.needsUpdate = true`, `normal.needsUpdate = true`. Ponieważ pozycje zmieniają się co klatkę, ustawcie `EyeLids.frustumCulled = false` (albo przeliczcie bounding sphere).

Kontrola: przy `blink = squint = wide = pitch = 0` wzór daje pozycje z GLB co do 0,001 mm (sprawdzone na eksporcie).

## Gałki

- Kości `LeftEye`/`RightEye`, dzieci `Head`, rotacja spoczynkowa jednostkowa (w całym łańcuchu do `Hips` też brak rotacji w bind pose).
- W spoczynku oba oczy patrzą w +Z (`rest_gaze`) w układzie `Head`.
- Środki gałek = pozycje kości = `eyes.*.center`.
- Look-at: cel przeliczony do układu `Head`, `d = cel − center`; `yaw = atan2(d.x, d.z)`, `pitch = atan2(d.y, hypot(d.x, d.z))`, przycięcie do `gaze.limit_yaw` (±30°) i `gaze.limit_pitch` (±20°), kwaternion z Euler `(−pitch, yaw, 0)` w kolejności `'YXZ'`. Ten sam `pitch` idzie do powiek.

## Uwagi

- Stara korekta mrugnięcia w `main.ts` przestaje być potrzebna. Zostaje tylko ruch skóry z `eyeWide`, którego nie trzeba wygaszać przy mrugnięciu.
- Klucze `eyeBlink*`, `eyeSquint*` i `eyeLook*` na `Sniffer_mesh` są puste, więc TalkingHead może je dalej ustawiać bez efektu ubocznego. Ich wartości z `mtAvatar` są jedynym źródłem dla gałek i powiek.
- Bind pose: w łańcuchu `LeftEye → Head → Neck → Spine2 → Spine1 → Spine → Hips` żaden węzeł nie ma rotacji.
