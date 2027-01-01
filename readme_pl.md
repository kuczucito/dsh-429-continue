# dsh-429-continue

[English](README.md) | **Polski** | [Español](readme_es.md)

Mały plugin działający wyłącznie po stronie hosta dla [DeepSeekRuntime (DSH)](https://github.com/deepseek-ai). Gdy sesja otrzyma błąd HTTP 429 / przekroczenia limitu żądań, plugin czeka **60 sekund**, a następnie wysyła do tej samej sesji ten prompt:

```text
continue
```

## Wymagania

- DSH `0.4.0-rc.2` lub nowszy w linii `0.4.x`
- Node.js 20 lub nowszy

## Instalacja z GitHuba

### Opcja A — instalacja przez interfejs graficzny DeepSeekRuntime (zalecana)

1. Otwórz DeepSeekRuntime i przejdź do **Plugins** na pasku bocznym.
2. Kliknij **Add plugin**. Sąsiednie menu oferuje także **Install a third-party plugin**.
3. W polu **Package name or address** wpisz:

   ```text
   https://github.com/kuczucito/dsh-429-continue.git
   ```

4. Kliknij **Install**, potwierdź w oknie **Install plugin**, a następnie kliknij **Install** ponownie.
5. Jeśli pojawi się przycisk **Enable now**, kliknij go.
6. Sprawdź, czy `dsh-429-continue` jest na liście, a jego komponent ma status **Running**.

### Opcja B — instalacja pakietu bezpośrednio przez menedżer pluginów

Zainstaluj to repozytorium przez menedżer pluginów DSH:

```text
plugin_manager install_bundle https://github.com/kuczucito/dsh-429-continue.git
```

Jeśli wolisz krótszy zapis:

```text
plugin_manager install_bundle github:kuczucito/dsh-429-continue
```

Menedżer pluginów instaluje pakiet w aktywnym profilu, stosuje patch bundle i aktywuje wpis `dsh-429-continue`.

### Opcja C — sklonuj lokalnie i zainstaluj katalog

```powershell
git clone https://github.com/kuczucito/dsh-429-continue.git
```

Następnie zainstaluj ten katalog lokalny przez DSH:

```text
plugin_manager install_bundle C:\path\to\dsh-429-continue
```

### Sprawdź, czy plugin jest aktywny

W interfejsie graficznym pakiet `dsh-429-continue` powinien być widoczny na stronie **Plugins**, a jego komponent powinien mieć status **Running**.

W menedżerze pluginów wyszukaj wpis:

```text
include:dsh-429-continue  moduleName=dsh-429-continue  enabled=true  fiberPhase=active
```

Po aktywacji nie jest potrzebna żadna dodatkowa konfiguracja.

### Odinstalowanie

W interfejsie graficznym otwórz **Plugins**, wybierz `dsh-429-continue`, kliknij **Uninstall** i potwierdź.

Przez menedżer pluginów:

```text
plugin_manager remove_bundle dsh-429-continue
```

## Działanie

- Nasłuchuje zdarzenia `agent/error` i rozpoznaje HTTP 429, kody limitu żądań oraz typowe komunikaty o przekroczeniu limitu, również zagnieżdżone w przyczynach błędu.
- Utrzymuje jeden oczekujący timer na sesję. Kolejne błędy 429 ponownie rozpoczynają 60-sekundowe oczekiwanie od najnowszego błędu, więc wysyłany jest tylko jeden `continue`.
- Późniejszy błąd inny niż 429 anuluje oczekujący timer.
- Jeśli sesja nie jest już aktywna, plugin wznawia ją przez kontroler sesji DSH przed wysłaniem, więc przełączenie na inną sesję nie gubi oczekującego promptu.
- Plugin pomija prompt, jeśli sesja jest zarchiwizowana, jest sesją podagenta lub sesją poboczną, jest w trakcie działania, ma już oczekującą pracę w skrzynce odbiorczej albo od błędu pojawiła się nowa aktywność użytkownika lub asystenta.
- Wygenerowana wiadomość ma źródło oznaczone jako `dsh-429-continue`, więc można ją odróżnić od promptu użytkownika.
- Jeśli automatyczne `continue` samo otrzyma 429, rozpoczyna się kolejne 60-sekundowe oczekiwanie. Nie ma stałego limitu prób.
- Nasłuch jest globalny, więc nowe i istniejące sesje są śledzone niezależnie.
- Oczekujące odzyskania są zapisywane w `$DSH_HOME/dsh-429-continue/pending.json`, więc przetrwają ponowne uruchomienie DSH lub restart komputera.
- Po ponownym uruchomieniu oczekujące wpisy są przywracane; wpisy, których termin już minął, są dostarczane wkrótce po załadowaniu pluginu.
- Wpis oczekujący jest usuwany, gdy jego timer zadziała, zostanie zastąpiony przez nowszy błąd 429 lub anulowany przez nowszy błąd inny niż 429.

## Pliki

- `index.js` — implementacja pluginu i eksportowane funkcje pomocnicze.
- `cordis.patch.yml` — patch bundle dodający wpis pluginu.
- `test/continue.test.mjs` — testy jednostkowe z deterministycznym zegarem.
- `README.md` — dokumentacja angielska.
- `readme_es.md` — dokumentacja hiszpańska.

## Rozwój i testy

```powershell
npm test
```

Możesz też uruchomić plik testowy bezpośrednio, bez podprocesu runnera testów:

```powershell
node .\test\continue.test.mjs
```

Testy obejmują rozpoznawanie 429, 60-sekundowe opóźnienie, łączenie timerów, pomijanie nieaktualnych timerów, wznawianie nieaktywnych sesji, filtrowanie zarchiwizowanych sesji i podagentów, śledzenie wielu sesji, trwałość między ponownymi uruchomieniami/restartem komputera oraz zwalnianie zasobów.

## Licencja

MIT
