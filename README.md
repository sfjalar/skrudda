# Skrudda

**Skrudda** er hrein og einföld minnisbókarviðbót fyrir hliðarglugga Google Chrome (Chrome Side Panel) á íslensku. Hún er skrifuð með Manifest V3 og innbyggðum ES-einingum án nokkurra þýðingarskrefa eða ytri pakka (*zero-build*).

## Helstu eiginleikar

- **Yfirlit minnisbóka**: Sjáðu allar minnisbækur raðaðar eftir síðustu breytingu, stofnaðu nýja minnisbók, afritaðu texta með einum smelli eða eyddu minnisbók með staðfestingarglugga.
- **Ritill með textasniði**:
  - Fyrirsagnir (`H1`, `H2`, `H3`) í felliglugga (eða `# `, `## `, `### ` fremst í línu)
  - Feitletrun
  - Skáletrun
  - Yfirstrikun
  - Atriðalisti
  - Áherslulitur (kveikja og slökkva á merkingum)
  - Afturkalla og endurtaka (Undo / Redo) aftast í tækjastiku
- **Sjálfvirk vistun**: Breytingar vistast sjálfkrafa í `chrome.storage.local` og samstillast á milli glugga.
- **Ljóst og dökkt þema**: Aðlagast sjálfkrafa útlitsstillingum stýrikerfisins (`prefers-color-scheme`).

## Uppsetning í Chrome

1. Opnaðu `chrome://extensions` í Google Chrome.
2. Kveiktu á **Developer mode** efst í hægra horninu.
3. Smelltu á **Load unpacked**.
4. Veldu möppuna `Minnisbók i Chrome`.
5. Smelltu á **Skrudda**-táknmyndina í tækjastikunni (eða festu hana við stikuna) til að opna hliðargluggann.

## Flýtilyklar í ritli

| Aðgerð | Windows / Linux | macOS |
| --- | --- | --- |
| Fyrirsögn 1 / 2 / 3 | `Ctrl + Alt + 1 / 2 / 3` | `Cmd + Option + 1 / 2 / 3` |
| Venjulegur texti | `Ctrl + Alt + 0` | `Cmd + Option + 0` |
| Markdown fyrirsögn | `# ` / `## ` / `### ` fremst í línu | `# ` / `## ` / `### ` fremst í línu |
| Feitletrun | `Ctrl + B` | `Cmd + B` |
| Skáletrun | `Ctrl + I` | `Cmd + I` |
| Yfirstrikun | `Ctrl + Shift + X` | `Cmd + Shift + X` |
| Áherslulitur | `Ctrl + Shift + H` | `Cmd + Shift + H` |
| Afturkalla (Undo) | `Ctrl + Z` | `Cmd + Z` |
| Endurtaka (Redo) | `Ctrl + Y` / `Ctrl + Shift + Z` | `Cmd + Shift + Z` |
| Fara úr titli í meginmál | `Enter` | `Enter` |

## Prófanir og táknmyndir

- **Keyra einingapróf**:
  ```bash
  node --test tests/run-tests.mjs
  ```
- **Endurgera PNG-táknmyndir**:
  ```bash
  node scripts/generate-icons.mjs
  ```
