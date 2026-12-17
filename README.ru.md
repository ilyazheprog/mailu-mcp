# ![Mailu MCP](docs/mailu.svg)

[![CI](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ilyazheprog/mailu-mcp?color=147b71)](https://github.com/ilyazheprog/mailu-mcp/releases/latest)
[![Coverage gate](https://img.shields.io/badge/coverage_gate-90%25-167469)](scripts/coverage.sh)
[![CodeQL](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/codeql.yml/badge.svg)](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/codeql.yml)
[![MIT](https://img.shields.io/badge/license-MIT-38567d)](LICENSE)

**[Установить с ИИ](docs/INSTALL-AI.ru.md)** · [Демо](https://ilyazheprog.com/cases/mailu-mcp#demo) · [30 инструментов](docs/TOOLS.md) · [Безопасность](SECURITY.md) · [English](README.md)

Найди письмо, восстанови переписку и подготовь ответ в своём ящике Mailu. Сервер работает локально. **По умолчанию отправку подписывает человек, удаление выключено.**

[Как подписывать письма и управлять правами](docs/PERMISSIONS.ru.md) · [Два ящика в mcp.json](examples/mcp.json)

## С чего начать

| Задача                | Как запустить                       | Что доступно                                            |
| --------------------- | ----------------------------------- | ------------------------------------------------------- |
| Проверить подключение | `node dist/src/main.js doctor`      | Вход по IMAP и SMTP с проверкой TLS без отправки письма |
| Разобрать входящие    | `node dist/src/main.js --read-only` | Шесть инструментов чтения подключённого ящика           |
| Подготовить ответ     | `node dist/src/main.js`             | Полный набор инструментов после настройки профиля       |

**Попробуй в полном режиме**

> Найди последнюю переписку с Example Studio. Коротко перечисли договорённости и открытые вопросы, затем сохрани ответ в черновиках.

Сервер читает письма по IMAP, собирает цепочку по заголовкам и сохраняет черновик локально. Он также пробует синхронизировать его с почтовой папкой «Черновики».

[Попробовать тестовый ящик](https://ilyazheprog.com/cases/mailu-mcp#demo) · [Скачать релиз](https://github.com/ilyazheprog/mailu-mcp/releases/latest) · [История версий](CHANGELOG.md)

[![Демо. После переноса встречи сервер блокирует отправку до повторной подписи.](docs/approval.ru.gif)](https://ilyazheprog.com/cases/mailu-mcp#demo)

## Как устроена отправка

1. Запросите подтверждение и проверьте адресатов, скрытые копии, обе версии текста, список вложений и предупреждения о предыдущих контактах.
2. На отдельном устройстве или под изолированной учётной записью подпишите конкретную версию письма ключом Ed25519. Любая правка отменяет подтверждение. По умолчанию подпись действует пять минут.
3. Сервер проверит подпись и использует её один раз. Если SMTP-соединение оборвётся до получения ответа, повторная отправка заблокируется. Команда `reconcile_send` поищет копию в «Отправленных» без повторной отправки.

В режиме с подписью перенос в корзину и окончательное удаление подтверждаются отдельно. Для доверенного подключения можно явно отключить подпись отдельно для отправки и удаления. Помощник может без такой подписи менять флаги, перемещать письма между обычными папками и управлять профилями подключения. Ограничьте доступ к этим операциям в клиенте.

## Проверка без доступа к почте

Понадобятся Linux, Node.js 22.16+ или 24, Python 3.12+, npm и OpenSSL. Тесты используют вымышленные письма и локальные серверы с TLS.

```bash
git clone https://github.com/ilyazheprog/mailu-mcp.git
cd mailu-mcp
npm ci --ignore-scripts
npm test
node dist/src/main.js mailbox list
```

При первом запуске вы увидите пустой список `[]`. Чтобы подключить тестовый ящик, выполните `node dist/src/main.js mailbox add work` в своём терминале. Там же введите пароли. Не передавайте их в чат.

Настройте клиент по [примеру для Codex](examples/codex-config.toml), заменив пути на свои. Перезапустите клиент и вызовите `test_connection`. Команда проверит IMAP и SMTP без отправки письма. До подключения доступны шесть инструментов настройки, после перезапуска с профилем — до 30 в зависимости от прав.

## Хранение данных

Сервер на TypeScript общается с клиентом через stdio. Модуль на Python читает IMAP и разбирает MIME, а Nodemailer формирует и отправляет сообщения. Профили и состояние операций хранятся в зашифрованном файле AES-256-GCM. Вложения и файлы для проверки сохраняются отдельно, их нужно защитить самостоятельно.

**До работы с настоящей почтой** изучите [модель безопасности](SECURITY.md). Клиент может передавать содержимое писем провайдеру модели. Изолируйте приватный ключ, секреты и установленный код от доступа помощника.

Проект независимый и находится на ранней стадии разработки. [Руководство](docs/SETUP.md) описывает Docker, установку ключей и восстановление после сбоев. [Список проверок и ограничений](docs/VALIDATION.md) поможет подготовиться к запуску.

## Проверки и покрытие

CI проверяет покрытие строк отдельно для скомпилированного TypeScript и модуля IMAP на Python. Порог для каждого — 90%. [Отчёты CI](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/ci.yml) содержат результаты по файлам для Node 22 и 24.

[Проверить сборку](docs/SETUP.md#verify-build-provenance) · [OpenSSF Scorecard](https://github.com/ilyazheprog/mailu-mcp/actions/workflows/scorecard.yml)

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install coverage==7.10.7
npm run coverage
```

[Лицензия MIT](LICENSE) · [Илья Женецкий](https://ilyazheprog.com)
