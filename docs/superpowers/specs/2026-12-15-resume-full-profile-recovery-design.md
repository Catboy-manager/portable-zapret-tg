# Design — восстановление полным прогоном после сна и вместо degradation-переборов

Дата: 2026-12-15  
Статус: одобрено пользователем

## Intent

После выхода ПК из сна обход в ZapretTG падает и восстанавливается только ручным нажатием «Прогон всех профилей». Пользователь просит убрать это ручное действие и заменить фоновые переборы полным прогоном: он почти всегда находит хотя бы один рабочий профиль и даёт более информативную матрицу.

Выбранный вариант: **composite** — полный прогон после `powerMonitor.resume` и замена `autoSwitch('degradation')` на тот же полный прогон.

## Goals

- После выхода из сна приложение само запускает полный прогон, не требуя нажатия кнопки.
- При трёх подряд провальных проверках (`degradation`) запускается полный прогон вместо перебора трёх кандидатов.
- Полный прогон используется один и тот же для кнопки, resume и degradation: freeze настроек, transient-применение всех профилей, параллельные зонды, один повтор при `criticalBlocked`, применение winner.
- Сохраняются voice defer, `manualProfileLock`, invalid-profile quarantine, cooldown, честный статус проверки и предупреждение «все таргеты провалены…».

## Non-goals

- Не изменять Linux-копию, корневые `.bat`/`service.bat`, `config/`, `history/`, `logs/`, `RUN_AS_ADMIN.txt` основной установки `F:\ZTG`.
- Не перезаписывать уже опубликованный release asset `v1.3.2`.
- Не менять StreamTube и SABR-исследования.
- Не добавлять новый UI-экран; прогресс и статус идут через существующие `run-progress`/статусные сообщения.
- Не отключать ручной «Авто-подбор» и не менять его семантику.

## Constraints

- Electron main process + CommonJS; тесты `node --test tests/*.test.js` из `app/`.
- Секреты (`tgProxy`, ключи, токены) не логируются и не попадают в события.
- `dist*` не версионируется; бинарники — только GitHub release assets.
- TDD: сначала RED-тесты, затем production-правки.
- Любые коммиты — от `Catboy-manager`.

## Root causes (evidence)

### Нет обработки сна

- `grep` по `app/` не находит запуска `powerMonitor`; в `main.js` нет обработчиков `suspend/resume/unlock`.
- Для приложения выход из сна — обычный очередной тик `Monitor.start()` (`monitor.js:215-224`).

### Деградация перебирает только 3 профиля

- `monitor.js:602-613`: порог `failThreshold` (по умолчанию 3) вызывает `autoSwitch('degradation')`.
- `monitor.js:449-497`: `autoSwitch` берёт `candidateCount` (по умолчанию 3) кандидатов из `rankCandidates`, применяет их по одному с паузой 4500 мс и одной проверкой `post-switch`.
- `monitor.js:568-577`: при провале всех кандидатов выполняется rollback к предыдущему профилю, `consecutiveFails` сбрасывается.
- `monitor.js:457-462`: `cooldownSec` (минимум 60 с, по умолчанию 600 с) может полностью пропустить degradation-попытку.

### Полный прогон работает, потому что проверяет всё

- `main.js:577-624`: `runAllProfiles` замораживает `settings`, вызывает `applyProfileTransient` для каждого профиля, использует `monitor.probeOnce` с `probeTimeoutMs = fullRunProbeTimeoutMs`, а в `finish` применяет winner через `applyProfile(..., { manual: false })`.
- `profile-matrix.js:80-236`: transient-применение, параллельные зонды, scoring, `criticalBlocked`, `manual lock` и один повтор в `runFullSelection` (`profile-matrix.js:282-306`).
- `winws.js:54-56`: `startUser()` сам останавливает уже запущенный winws; `winws.js:132-144`: `stopUser()` убивает оба образа движка. Гипотеза про «застарелый фильтр из-за отсутствия stopUser в main.applyProfile» не является основной причиной.

### Логи подтверждают симптом

- 15.12 17:00Z: три провальных interval-проверки → `Starting auto-switch` → `ALT3`, `ALT`, `ALT13`, `ALT2` дали 1–4/9 → снова провальные interval-проверки. Ручной полный прогон после этого восстановил обход.
- 14.12 21:39Z: degradation пропущен по cooldown; 14.12 16:57Z тот же перебор из трёх кандидатов дал 6/9, 4/9, 2/9 и rollback.
- 13.12 20:29Z degradation снова пропущен по cooldown.

## Approaches and decisions

### Выбран composite

1. Вынести тело обработчика `runAllProfiles` из `main.js:577-624` в общую функцию `runFullRun({ reason, ... })`.
2. IPC `runAllProfiles` остаётся публичной кнопкой и вызывает ту же функцию с `reason: 'manual'`.
3. Добавить в `main.js` главный `powerMonitor` из `electron`; на `resume` (и повторный `unlock` в рамках одного окна) планировать `runFullRun({ reason: 'resume' })` с задержкой ~20 с через один debounce-таймер.
4. В `Monitor` добавить инъекцию `onDegraded`. В `tick()` при достижении `failThreshold` вызывать `onDegraded('degradation')`, если он задан; иначе оставить текущий `autoSwitch('degradation')` как fallback для тестов и старых вызовов.
5. Между вызовом и запуском full-run действуют guard'ы:
   - уже идущий `runToken` → дедупликация, новый запуск не стартует;
   - `voice.isActive()` → пропуск с логированием `switch_deferred` и отложенный запуск после voice-idle через следующий тик мониторинга;
   - `vpnWatcher.pausedByUs` → пропуск, чтобы не проверять профили через туннель;
   - `manualProfileLock` → автоматический запуск не меняет зафиксированный профиль (кнопка по-прежнему может собрать матрицу и показать winner без применения);
   - `cooldownSec` → защита от повторных full-run при частых `suspend/resume`.
6. Причины запуска (`manual`, `resume`, `degradation`) писать в `app.log` и structured event, без секретов.

Отклонено:

- «Только resume-hook» — не убирает переборы при degradation и оставляет cooldown-пропуски.
- «Только замена degradation» — после сна восстановление ждёт следующего порога провалов и может снова уйти в cooldown.
- «Явный stopUser в main.applyProfile как основное исправление» — `startUser()` уже делает stop, симптом объясняется стратегией выбора профиля, а не застарелым процессом.

## Order of work

1. RED-тесты: новый `resume-full-run.test.js` плюс дополнение `full-run-retry.test.js` и `monitor-speed.test.js` на вызов `onDegraded` и дедупликацию.
2. Извлечь `runFullRun` в `app/main.js`, сохранить семантику IPC и `finally`-логику (monitor resume, VPN pause, restart pending, runToken).
3. Добавить `RecoveryTrigger`/эквивалент с debounce, cooldown и guard'ами; подключить `powerMonitor.on('resume')` и `Monitor.onDegraded`.
4. Обновить тесты и прогнать весь suite; проверить `node --check` изменённых JS.
5. Локальная проверка на `F:\ZTG` без перезаписи рабочего `config/`, `history/`, `logs/`; симулировать resume и degradation по логам.
6. Отдельно согласовать номер версии, tag/release и обновление бинарников; `v1.3.2` asset не трогать.

## Verification

- `node --test tests/*.test.js` из `app/` — 100% зелёный, включая новые тесты.
- Тест: `powerMonitor.resume` → один `runFullSelection` через задержку; повторный resume в окне не создаёт второй run.
- Тест: `degradation` вызывает full-run вместо `autoSwitch`; при активном `manualProfileLock` winner не применяется.
- Тест: voice active откладывает full-run; VPN pause и уже идущий run блокируют запуск.
- Тест: `runFullSelection` сохраняет один retry, `CRITICAL_BLOCK_MESSAGE`, invalid-profile quarantine и freeze настроек.
- На живой установке: после сна/имитации resume в логах есть `Full run requested (resume)`, прогресс по всем профилям и финальный `Full run finished; best profile applied`; вручную кнопку нажимать не требуется.
- Сканирование изменённых файлов/логов на raw secret/token/password — ничего не найдено.
