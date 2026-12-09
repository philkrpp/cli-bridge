# Decisions

<!--
Datiert, append-only, neueste oben. Alte Einträge nie ändern oder löschen;
eine Revision ist ein neuer Eintrag mit "Ersetzt:".
Vor Analyse und Grilling lesen; widerspricht etwas einem Eintrag: nachfragen, ob er noch gilt.

## YYYY-MM-DD – Kurztitel
Entscheidung: …
Grund: …
Quelle: <Spec-/Plan-Pfad oder "Chat YYYY-MM-DD">
Ersetzt: YYYY-MM-DD – <Titel>   (nur bei Revision)
-->

## 2026-12-09 – Hosted Skills: Skill-Freigaben per Claude-Schalter abschalten
Entscheidung: Hosted-skills-Turns laufen mit `CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG=1`. Damit dürfen Skills und Commands des Seats keine Tools vorab freigeben. Der eigene `allowed-tools`-Parser samt Deny-Liste für freigegebene Tools entfällt. Der Read-Deny-Zaun (inkl. Seat-Geheimnisse vor ihrem Entstehen) und die Prüfung auf Links aus dem Skills-Ordner bleiben als zweite Linie.
Grund: Drei Review-Runden fanden immer neue YAML-Formen, die der Parser übersah. Live gemessen 2026-12-09 (Claude Code 2.1.340): Mit dem Schalter wurden ein von einem Skill freigegebenes Read außerhalb und ein freigegebenes MCP-Tool abgelehnt, ohne ihn liefen beide; die Cloud-Skills laden weiter.
Quelle: Review-Runde 3 2026-12-09, docs/superpowers/specs/2026-12-09-claude-skills-full-account-design.md
Ersetzt: 2026-12-09 – Hosted Skills: Deny-Zaun gegen Skill-Freigaben (nur der Teil „jedes Tool, das ein Skill vorab freigibt“)

## 2026-12-09 – Hosted Skills: Deny-Zaun gegen Skill-Freigaben
Entscheidung: Hosted-skills-Turns bekommen per `--settings` `disableAllHooks` und eine `permissions.deny`-Liste: Read auf alles neben dem Pfad `/` → Skills-Ordner (pro Turn neu aufgebaut, Abbruch über 1000 Nachbarn) und jedes Tool, das ein Skill des Seats in `allowed-tools` vorab freigibt und das nicht auf der Bridge-Allowlist steht. Arbeitsverzeichnis: ohne Session `mkdtemp` und danach gelöscht, mit Session ein festes Verzeichnis pro Session (pro Turn geleert, nie gelöscht).
Grund: Live gemessen 2026-12-09: Ein Skill mit `allowed-tools: Read` las eine Datei außerhalb der Allow-Regel, einer mit einem MCP-Tool rief dieses trotz `dontAsk` und fehlender Allowlist auf. Deny-Regeln schlagen beides (gemessen). Turns einer Session laufen nicht serialisiert, darum wird das Session-Verzeichnis nicht gelöscht; `--resume` braucht dasselbe cwd.
Quelle: Review 2026-12-09, docs/superpowers/specs/2026-12-09-claude-skills-full-account-design.md
Ersetzt: 2026-12-09 – Cloud-Skills und voller Account für Claude-Turns (nur Punkt 1: Arbeitsverzeichnis und Read-Begrenzung)

## 2026-12-09 – Cloud-Skills und voller Account für Claude-Turns
Entscheidung: (1) Operator-Schalter `BRIDGE_CLAUDE_HOSTED_SKILLS=1`: hosted-safe-Turns ohne Request-MCP und ohne Profil laden zusätzlich die `user`-Settings-Quelle (nur dort liegen die synchronisierten claude.ai-Skills), bekommen das `Skill`-Tool und `Read` nur für `<CLAUDE_CONFIG_DIR>/skills/**`, und laufen in einem frischen leeren Arbeitsverzeichnis. Bash/Edit/Write/Web bleiben gesperrt, Connector-Allowlist unverändert. (2) Operator-Schalter `BRIDGE_CLAUDE_FULL_ACCOUNT=1`: byob-Turns ohne Profil laufen mit allen Settings-Quellen, ohne `--strict-mcp-config` (alle claude.ai-Connectoren plus Request-MCP) und mit den Cloud-Skills. Profil-Turns bleiben isoliert, Auto-Memory bleibt aus. (3) Rollout: lokal, dann s5 (dev), dann s6 (prod) nach eigener Freigabe.
Grund: Messung 2026-12-09: Cloud-Skills (`anthropic-skills:*`) erscheinen nur mit `--setting-sources` inkl. `user`; `Read(<skills>/**)` unter `dontAsk` verweigert Lesen außerhalb, Lesen im Arbeitsverzeichnis ist aber immer erlaubt, daher leeres cwd. Auf den Bridge-Hosts gehört `~/.claude` nur der Bridge (keine Operator-CLAUDE.md/Hooks), das Isolationsrisiko vom 2026-10-14 betrifft dort nicht.
Quelle: Chat 2026-12-09, docs/superpowers/specs/2026-12-09-claude-skills-full-account-design.md
