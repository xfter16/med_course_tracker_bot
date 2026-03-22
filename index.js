require('dotenv').config();

const { Telegraf, Markup, session } = require('telegraf');
const Database = require('better-sqlite3');

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN is missing in .env');

const TZ = process.env.TZ || 'Europe/Berlin';

/* =========================================================
   DATABASE
========================================================= */

const db = new Database('medbot.sqlite');
db.pragma('journal_mode = WAL');

// --- base tables ---
db.exec(`
CREATE TABLE IF NOT EXISTS medicines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  doses_per_day INTEGER NOT NULL,
  daily_progress INTEGER NOT NULL DEFAULT 0,
  total_days INTEGER NOT NULL,
  completed_days INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_medicines_chat ON medicines(chat_id);

CREATE TABLE IF NOT EXISTS chat_state (
  chat_id INTEGER PRIMARY KEY,
  last_day TEXT NOT NULL
);
`);

// --- migration: add notified_day safely ---
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  if (!cols.includes(column)) {
    db.exec(ddl);
  }
}

ensureColumn(
  'chat_state',
  'notified_day',
  `ALTER TABLE chat_state ADD COLUMN notified_day TEXT`
);

/* =========================================================
   PREPARED STATEMENTS
========================================================= */

const qList = db.prepare(`SELECT * FROM medicines WHERE chat_id = ? ORDER BY id DESC`);
const qGetById = db.prepare(`SELECT * FROM medicines WHERE chat_id = ? AND id = ?`);

const qInsert = db.prepare(`
  INSERT INTO medicines (chat_id, name, doses_per_day, total_days)
  VALUES (?, ?, ?, ?)
`);

const qUpdate = db.prepare(`
  UPDATE medicines
  SET name = ?, doses_per_day = ?, total_days = ?
  WHERE chat_id = ? AND id = ?
`);

const qUpdateDailyProgress = db.prepare(`
  UPDATE medicines SET daily_progress = ? WHERE chat_id = ? AND id = ?
`);

const qUpdateCompletedDays = db.prepare(`
  UPDATE medicines SET completed_days = ? WHERE chat_id = ? AND id = ?
`);

const qDelete = db.prepare(`DELETE FROM medicines WHERE chat_id = ? AND id = ?`);

const qGetChatState = db.prepare(`
  SELECT last_day, notified_day FROM chat_state WHERE chat_id = ?
`);

const qUpsertChatState = db.prepare(`
  INSERT INTO chat_state (chat_id, last_day, notified_day)
  VALUES (?, ?, NULL)
  ON CONFLICT(chat_id)
  DO UPDATE SET last_day = excluded.last_day, notified_day = NULL
`);

const qSetNotifiedDay = db.prepare(`
  UPDATE chat_state SET notified_day = ? WHERE chat_id = ?
`);

const qResetDailyForChat = db.prepare(`
  UPDATE medicines SET daily_progress = 0 WHERE chat_id = ?
`);

/* =========================================================
   HELPERS
========================================================= */

function clampInt(n, min, max) {
  const x = parseInt(String(n), 10);
  if (Number.isNaN(x)) return null;
  return Math.min(max, Math.max(min, x));
}

function todayYmdInTz(timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function ensureDailyReset(chatId) {
  const today = todayYmdInTz(TZ);
  const row = qGetChatState.get(chatId);

  if (!row) {
    qUpsertChatState.run(chatId, today);
    return { shouldNotify: false };
  }

  if (row.last_day !== today) {
    const tx = db.transaction(() => {
      qResetDailyForChat.run(chatId);
      qUpsertChatState.run(chatId, today);
    });
    tx();
    return { shouldNotify: true };
  }

  return { shouldNotify: row.notified_day !== today };
}

function markNotifiedToday(chatId) {
  qSetNotifiedDay.run(todayYmdInTz(TZ), chatId);
}

function isDoneToday(med) {
  return med.daily_progress >= med.doses_per_day;
}

function medBtnText(m) {
  return `💊 #${m.id} ${m.name} (${m.daily_progress}/${m.doses_per_day})`;
}

function parseMedId(text) {
  const m = text.match(/#(\d+)/);
  return m ? Number(m[1]) : null;
}

/* =========================================================
   KEYBOARDS
========================================================= */

function mainMenu() {
  return Markup.keyboard([
    ['📋 Лекарства', '📊 Дневной отчёт'],
    ['➕ Добавить', '✏️ Изменить'],
    ['🗑 Удалить'],
  ]).resize();
}

function nav() {
  return ['⬅️ Назад', '🏠 Домой'];
}

function cancel() {
  return ['✖️ Отмена', '🏠 Домой'];
}

function listKbToday(chatId) {
  const meds = qList.all(chatId).filter(m => !isDoneToday(m));
  const rows = meds.map(m => [medBtnText(m)]);
  rows.push(nav());
  return Markup.keyboard(rows.length ? rows : [nav()]).resize();
}

function listKbAll(chatId) {
  const meds = qList.all(chatId);
  const rows = meds.map(m => [medBtnText(m)]);
  rows.push(nav());
  return Markup.keyboard(rows.length ? rows : [nav()]).resize();
}

/* =========================================================
   SESSION / STATE
========================================================= */

function ensureSession(ctx) {
  ctx.session ??= {};
  ctx.session.screen ??= 'HOME';
  ctx.session.stack ??= [];
  ctx.session.temp ??= {};
}

function goHome(ctx) {
  ctx.session.screen = 'HOME';
  ctx.session.stack = [];
  ctx.session.temp = {};
}

/* =========================================================
   BOT
========================================================= */

const bot = new Telegraf(BOT_TOKEN);
bot.use(session());

bot.start(ctx => {
  ensureSession(ctx);
  goHome(ctx);
  return ctx.reply('Привет! Я трекер приёма лекарств 💊', mainMenu());
});

bot.hears('🏠 Домой', ctx => {
  ensureSession(ctx);
  goHome(ctx);
  return ctx.reply('Главное меню:', mainMenu());
});

/* ---------- LIST ---------- */

bot.hears('📋 Лекарства', ctx => {
  ensureSession(ctx);
  ctx.session.screen = 'LIST';
  const { shouldNotify } = ensureDailyReset(ctx.chat.id);

  if (shouldNotify) {
    markNotifiedToday(ctx.chat.id);
    ctx.reply('Новый день — дневной прогресс обнулён ✅');
  }

  return ctx.reply(
    'Нажми на лекарство, чтобы отметить приём:',
    listKbToday(ctx.chat.id)
  );
});

/* ---------- DAILY REPORT ---------- */

bot.hears('📊 Дневной отчёт', ctx => {
  ensureSession(ctx);
  ensureDailyReset(ctx.chat.id);

  const meds = qList.all(ctx.chat.id);
  if (!meds.length) return ctx.reply('Пока нет лекарств.', mainMenu());

  const lines = meds.map(m => {
    const mark = isDoneToday(m) ? '✅' : '⬜️';
    const day = `${m.completed_days + 1}/${m.total_days}`;
    return `${mark} ${m.name} | день ${m.daily_progress}/${m.doses_per_day} | курс ${day}`;
  });

  return ctx.reply(
    '```\n' + lines.join('\n') + '\n```',
    { parse_mode: 'Markdown', ...mainMenu() }
  );
});

/* ---------- ADD ---------- */

bot.hears('➕ Добавить', ctx => {
  ensureSession(ctx);
  ctx.session.screen = 'ADD_NAME';
  ctx.session.temp = {};
  return ctx.reply('Название препарата:', Markup.keyboard([cancel()]).resize());
});

/* ---------- EDIT / DELETE LIST ---------- */

bot.hears('✏️ Изменить', ctx => {
  ensureSession(ctx);
  ctx.session.screen = 'EDIT_SELECT';
  return ctx.reply('Выбери лекарство:', listKbAll(ctx.chat.id));
});

bot.hears('🗑 Удалить', ctx => {
  ensureSession(ctx);
  ctx.session.screen = 'DELETE_SELECT';
  return ctx.reply('Выбери лекарство:', listKbAll(ctx.chat.id));
});

/* ---------- TEXT HANDLER ---------- */

bot.on('text', async ctx => {
  ensureSession(ctx);
  const chatId = ctx.chat.id;
  const text = ctx.message.text;
  ensureDailyReset(chatId);

  const id = parseMedId(text);

  switch (ctx.session.screen) {
    case 'LIST': {
      if (!id) return;
      const med = qGetById.get(chatId, id);
      if (!med || isDoneToday(med)) return;

      const progress = med.daily_progress + 1;

      db.transaction(() => {
        qUpdateDailyProgress.run(progress, chatId, id);
        if (progress >= med.doses_per_day) {
          qUpdateCompletedDays.run(med.completed_days + 1, chatId, id);
          if (med.completed_days + 1 >= med.total_days) {
            qDelete.run(chatId, id);
            ctx.reply(`курс препарата ${med.name} завершен`);
          }
        }
      })();

      return ctx.reply('Отмечено ✅', listKbToday(chatId));
    }

    case 'ADD_NAME': {
      if (text === '✖️ Отмена') return goHome(ctx), ctx.reply('Отменено', mainMenu());
      ctx.session.temp.name = text;
      ctx.session.screen = 'ADD_DOSES';
      return ctx.reply('Сколько раз в день?');
    }

    case 'ADD_DOSES': {
      const doses = clampInt(text, 1, 50);
      if (!doses) return ctx.reply('Введите число 1–50');
      ctx.session.temp.doses = doses;
      ctx.session.screen = 'ADD_DAYS';
      return ctx.reply('Сколько дней курс?');
    }

    case 'ADD_DAYS': {
      const days = clampInt(text, 1, 3650);
      if (!days) return ctx.reply('Введите число 1–3650');

      qInsert.run(chatId, ctx.session.temp.name, ctx.session.temp.doses, days);
      goHome(ctx);
      return ctx.reply('Добавлено ✅', mainMenu());
    }

    case 'DELETE_SELECT': {
      if (!id) return;
      const med = qGetById.get(chatId, id);
      if (!med) return;
      qDelete.run(chatId, id);
      goHome(ctx);
      return ctx.reply(`Удалено: ${med.name}`, mainMenu());
    }
  }
});

/* =========================================================
   LAUNCH
========================================================= */

bot.launch();
process.once('SIGINT', () => bot.stop());
process.once('SIGTERM', () => bot.stop());
