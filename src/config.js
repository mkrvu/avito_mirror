import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Простой загрузчик .env (без зависимостей). Переменные окружения имеют приоритет.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  // Публичный адрес сервиса (https://hub.example.ru). Нужен для вебхуков Авито
  // и для того, чтобы Авито мог скачивать фид автозагрузки и фотографии.
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  // Пароль для входа в веб-интерфейс. Пустой — вход без пароля (только для локального запуска!).
  appPassword: env.APP_PASSWORD || '',
  // Секрет для подписи cookie сессии.
  sessionSecret: env.SESSION_SECRET || env.APP_PASSWORD || 'change-me',
  dataDir: path.resolve(ROOT, env.DATA_DIR || 'data'),
  avitoApiBase: (env.AVITO_API_BASE || 'https://api.avito.ru').replace(/\/+$/, ''),
  // Как часто опрашивать чаты, если вебхук не подключён (секунды).
  pollInterval: Number(env.POLL_INTERVAL || 30),
  // Даже с вебхуком периодически сверяемся (на случай пропущенных событий), секунды.
  pollIntervalWithWebhook: Number(env.POLL_INTERVAL_WITH_WEBHOOK || 300),
};

fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
