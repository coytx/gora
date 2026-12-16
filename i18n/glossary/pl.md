# Polish (pl) glossary

Source: English catalogue (`i18n/catalogue/en.json`), tone and meaning checked against Russian. Compact labels,
calm and precise, second person singular informal ("Ty", capitalised in Polish UI text where it addresses the user).

## Terms

| English / Russian | Polish | Notes |
| --- | --- | --- |
| agent / агент | agent (pl. agenci, gen. agentów) | |
| main agent / orchestrator | główny agent / orkiestrator | |
| subagent | subagent | |
| helper / помощник | pomocnik (pl. pomocnicy) | external helpers: "zewnętrzni pomocnicy" |
| task / задача | zadanie (zadania, zadań) | board task: "zadanie z tablicy" |
| project / проект | projekt | |
| chat / чат | czat | |
| worktree | worktree | kept, as in the English UI; "osobne kopie" in prose |
| undo / Отменить | Cofnij | "Anuluj" is cancel only |
| cancel | Anuluj | |
| approve / Одобрить | Zatwierdź | "Zezwól" for allow/grant access, "Przyjmij" for accept a result |
| allow / deny | Zezwól / Odmów | |
| decline | Odrzuć | |
| Me (sidebar mode, was Space) | Me | product name, not translated; "Spaces" in the notes feature copy stays "Spaces" only where it names the mode |
| space (a notes space) | przestrzeń (pl. przestrzenie) | notesSpaces namespace |
| Work (sidebar mode, was Code) | Work | product name |
| limit / лимит | limit | |
| run / запуск | uruchomienie (noun), Uruchom (verb) | |
| preview / превью | podgląd | "Podgląd" panel |
| structure / blueprint / «Схема» | Schemat | tab "Schemat", "schemat backendu", "Schemat UX" |
| plan | plan | |
| plugin | plugin (pl. pluginy) | |
| skill | umiejętność | |
| persona | persona (pl. persony) | Hub personas |
| passport (project) | paszport | |
| goal / habit / step | cel / nawyk / krok | |
| board / column | tablica / kolumna | |
| background tasks | zadania w tle | panel "Tło" |
| private cloud | Chmura prywatna | |
| Hub, Studio, Gora, Claude, Codex, Kimi, MCP, ACP, Git, Docker, Finder, Mac | unchanged | product / technical names |
| model, provider | model, dostawca | |
| connection | połączenie | |
| server / device / role | serwer / urządzenie / rola | |
| secret | sekret | |
| archive / trash | archiwum / kosz | |

## Rules used

- Placeholders (`{name}`) and tool/function names (`goal_board`, `mac_request_access`, `set_groups`) unchanged.
- Plurals: all four CLDR forms (one / few / many / other). For strings with a placeholder `{count}`, `other` uses the
  genitive singular (1.5 dnia, 2.5 zadania).
- Quotes: Polish „…” instead of “…” or «…».
- Dates keep placeholder order but Polish order is day-month (`{weekday}, {day} {month}`); month names are 3-letter
  lowercase (sty, lut, mar, ...); weekday short forms: pon., wt., śr., czw., pt., sob., niedz.
- Limits/times: godz., min, s, d., tyg., mies., l.
- Mac wording (Mac, Finder, Pęk kluczy / Keychain) is translated for macOS; Windows/Linux `@other` variants are not
  written yet (see `i18n-check` "platform").
- Settings search keyword strings: English original kept and Polish synonyms appended (search in either language).
- Model-facing prompts (task prompts, automation templates) are translated but keep tool names, field names and JSON
  keys exactly.
