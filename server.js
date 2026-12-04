// =============================================================================
// SCHAAKSERVER MET WEBSOCKETS EN MYSQL (server.js)
// =============================================================================
// Deze server regelt:
// 1. Het serveren van de website (HTML, CSS, JS, afbeeldingen) via Express.
// 2. Real-time multiplayer schaken via WebSockets (ws library).
// 3. Inloggen en registreren met een echte MySQL database (XAMPP & Render).
//
// GESCHIKT VOOR: Lokaal testen met XAMPP en online zetten via Render.
// =============================================================================

const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');
const { Chess } = require('chess.js');
const mysql = require('mysql2/promise');
const crypto = require('crypto');

// -----------------------------------------------------------------------------
// STAP 1: Webserver opzetten met Express
// -----------------------------------------------------------------------------
const app = express();
const PORT = process.env.PORT || 3000;

// Middleware om JSON data in POST-verzoeken (inloggen/registreren) te kunnen lezen
app.use(express.json({ limit: '1mb' })); // ruimte voor een (verkleinde) profielfoto
app.use(express.urlencoded({ extended: true }));

// Serveer alle bestanden in deze map (zoals index.html, chess.html, style.css, etc.)
app.use(express.static(__dirname));

// Startpagina routering
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// -----------------------------------------------------------------------------
// STAP 2: MySQL Database Verbinding (XAMPP schaak_db)
// -----------------------------------------------------------------------------
// Lokaal (XAMPP): standaardwaarden hieronder.
// Online (Render + Aiven): zet DATABASE_URL, bijv.
//   mysql://avnadmin:wachtwoord@host.aivencloud.com:12345/defaultdb?ssl-mode=REQUIRED
// of de losse variabelen DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, DB_PORT (+ DB_SSL=true).
// Een DATABASE_URL die begint met postgres:// gebruikt PostgreSQL (bijv. gratis bij Aiven).
const isPostgres = /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL || '');

function maakDbConfig() {
  if (process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL);
    const sslMode = (url.searchParams.get('ssl-mode') || url.searchParams.get('sslmode') || '').toUpperCase();
    return {
      host: url.hostname,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'defaultdb',
      port: Number(url.port) || (isPostgres ? 5432 : 3306),
      ssl: sslMode && sslMode !== 'DISABLED' ? maakSsl() : undefined
    };
  }
  return {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'schaak_db',
    port: Number(process.env.DB_PORT) || 3306,
    ssl: process.env.DB_SSL === 'true' ? maakSsl() : undefined
  };
}

// SSL voor online databases. Met DB_CA_CERT (het CA-certificaat van Aiven) wordt
// het certificaat volledig gecontroleerd; zonder is de verbinding wel versleuteld.
function maakSsl() {
  return process.env.DB_CA_CERT
    ? { ca: process.env.DB_CA_CERT.replace(/\\n/g, '\n') }
    : { rejectUnauthorized: false };
}

const dbConfig = maakDbConfig();
const isLokaleDb = ['localhost', '127.0.0.1'].includes(dbConfig.host);
// Laat in de log zien welke database gebruikt wordt (zonder wachtwoord)
console.log(`🗄️ Database (${isPostgres ? 'PostgreSQL' : 'MySQL'}): ${dbConfig.user}@${dbConfig.host}:${dbConfig.port}/${dbConfig.database}` +
  ` (SSL: ${dbConfig.ssl ? 'aan' : 'uit'}, bron: ${process.env.DATABASE_URL ? 'DATABASE_URL' : 'DB_*-variabelen of standaard'})`);
if (process.env.RENDER && isLokaleDb) {
  console.warn('⚠️ Je draait op Render maar DATABASE_URL is niet ingesteld! Zet de Aiven Service URI in Environment.');
}
let laatsteDbFout = '';
function dbOfflineTekst() {
  return isLokaleDb
    ? 'Kan geen verbinding maken met MySQL. Start MySQL in het XAMPP Control Panel!'
    : `Kan geen verbinding maken met de online database (${laatsteDbFout || 'onbekende fout'}).`;
}

let db = null;

// PostgreSQL-verbinding met dezelfde vorm als mysql2, zodat de rest van de code
// niets hoeft te weten: db.query(sql, waarden) geeft [rijen] of [{ affectedRows, insertId }].
function maakPostgresDb() {
  const { Pool } = require('pg');
  const pool = new Pool({
    host: dbConfig.host,
    user: dbConfig.user,
    password: dbConfig.password,
    database: dbConfig.database,
    port: dbConfig.port,
    ssl: dbConfig.ssl,
    max: 5,
    connectionTimeoutMillis: 10000,
    query_timeout: 10000
  });
  pool.on('error', e => console.warn('⚠️ PostgreSQL-fout:', e.message));

  return {
    async query(sql, waarden = []) {
      let n = 0;
      let tekst = sql.replace(/\?/g, () => '$' + (++n)).replace(/`/g, '"'); // ? -> $1, `x` -> "x"
      const isInsert = /^\s*INSERT/i.test(tekst);
      if (isInsert && !/RETURNING/i.test(tekst)) tekst += ' RETURNING id';
      let r;
      try {
        r = await pool.query(tekst, waarden);
      } catch (e) {
        if (e.code === '23505') e.code = 'ER_DUP_ENTRY';                 // unieke waarde bestaat al
        else if (e.code === '57014' || /timeout/i.test(e.message)) e.code = 'PROTOCOL_SEQUENCE_TIMEOUT';
        throw e;
      }
      if (r.command === 'SELECT') return [r.rows];
      return [{ affectedRows: r.rowCount, insertId: isInsert ? r.rows[0]?.id : undefined }];
    }
  };
}

async function maakPostgresTabel(database) {
  await database.query(`
    CREATE TABLE IF NOT EXISTS gebruikers (
      id SERIAL PRIMARY KEY,
      gebruikersnaam VARCHAR(50) NOT NULL UNIQUE,
      wachtwoord VARCHAR(255) NOT NULL,
      elo INT DEFAULT 1200,
      gewonnen INT DEFAULT 0,
      verloren INT DEFAULT 0,
      remise INT DEFAULT 0,
      foto TEXT NULL,
      aangemaakt_op TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await database.query('ALTER TABLE gebruikers ADD COLUMN IF NOT EXISTS foto TEXT NULL');
  await database.query(`
    CREATE TABLE IF NOT EXISTS partijen (
      id SERIAL PRIMARY KEY,
      wit VARCHAR(50) NOT NULL,
      zwart VARCHAR(50) NOT NULL,
      wit_elo INT NULL,
      zwart_elo INT NULL,
      wit_punten INT DEFAULT 0,
      zwart_punten INT DEFAULT 0,
      uitslag VARCHAR(10) NOT NULL,
      reden VARCHAR(20) NULL,
      tijd_minuten INT NULL,
      gespeeld_op TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await database.query(`
    CREATE TABLE IF NOT EXISTS vriendschappen (
      id SERIAL PRIMARY KEY,
      van_id INT NOT NULL REFERENCES gebruikers(id) ON DELETE CASCADE,
      naar_id INT NOT NULL REFERENCES gebruikers(id) ON DELETE CASCADE,
      status VARCHAR(10) NOT NULL DEFAULT 'verzoek',
      aangemaakt_op TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (van_id, naar_id)
    )
  `);
}

// Initialiseer of haal de database op (met automatische herverbinding)
async function getDatabase() {
  if (db) {
    try {
      await db.query('SELECT 1');
      return db;
    } catch (e) {
      console.warn('⚠️ MySQL verbinding verbroken, probeert opnieuw te verbinden...');
      db = null;
    }
  }

  try {
    if (isPostgres) {
      const pgDb = maakPostgresDb();
      await maakPostgresTabel(pgDb);
      db = pgDb;
      console.log('✅ PostgreSQL Database verbonden & tabellen zijn klaar!');
      return db;
    }

    // Database aanmaken als die nog niet bestaat. Online mag dat soms niet
    // (de database bestaat daar al), dus een fout hier is geen probleem.
    try {
      const rootConn = await mysql.createConnection({
        host: dbConfig.host,
        user: dbConfig.user,
        password: dbConfig.password,
        port: dbConfig.port,
        ssl: dbConfig.ssl
      });
      try {
        await rootConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbConfig.database}\` CHARACTER SET utf8mb4;`);
      } finally {
        await rootConn.end();
      }
    } catch (e) {
      if (e.code === 'ECONNREFUSED' || e.code === 'ER_ACCESS_DENIED_ERROR' || e.code === 'ENOTFOUND') throw e;
      console.warn('ℹ️ Database aanmaken overgeslagen:', e.message);
    }

    db = mysql.createPool(dbConfig);

    // Elke query krijgt een tijdslimiet van 10 seconden, zodat een vastgelopen
    // MySQL niet de hele website laat hangen maar een duidelijke foutmelding geeft.
    const origineleQuery = db.query.bind(db);
    db.query = (sql, waarden) => origineleQuery(
      typeof sql === 'string' ? { sql, timeout: 10000 } : { timeout: 10000, ...sql },
      waarden
    );

    await db.query(`
      CREATE TABLE IF NOT EXISTS \`gebruikers\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`gebruikersnaam\` VARCHAR(50) NOT NULL UNIQUE,
        \`wachtwoord\` VARCHAR(255) NOT NULL,
        \`elo\` INT DEFAULT 1200,
        \`gewonnen\` INT DEFAULT 0,
        \`verloren\` INT DEFAULT 0,
        \`remise\` INT DEFAULT 0,
        \`foto\` MEDIUMTEXT NULL,
        \`aangemaakt_op\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Bestaande tabellen (van vóór de profielfoto) krijgen alsnog een foto-kolom
    try {
      await db.query('ALTER TABLE `gebruikers` ADD COLUMN `foto` MEDIUMTEXT NULL AFTER `remise`');
      console.log('🖼️ Kolom `foto` toegevoegd aan tabel `gebruikers`');
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e; // kolom bestaat al = prima
    }

    // Gespeelde partijen (voor de geschiedenis op de speelpagina)
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`partijen\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`wit\` VARCHAR(50) NOT NULL,
        \`zwart\` VARCHAR(50) NOT NULL,
        \`wit_elo\` INT NULL,
        \`zwart_elo\` INT NULL,
        \`wit_punten\` INT DEFAULT 0,
        \`zwart_punten\` INT DEFAULT 0,
        \`uitslag\` VARCHAR(10) NOT NULL,
        \`reden\` VARCHAR(20) NULL,
        \`tijd_minuten\` INT NULL,
        \`gespeeld_op\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX (\`wit\`), INDEX (\`zwart\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Vriendschappen: status 'verzoek' (van_id vroeg naar_id) of 'vrienden'
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`vriendschappen\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`van_id\` INT NOT NULL,
        \`naar_id\` INT NOT NULL,
        \`status\` VARCHAR(10) NOT NULL DEFAULT 'verzoek',
        \`aangemaakt_op\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY (\`van_id\`, \`naar_id\`),
        FOREIGN KEY (\`van_id\`) REFERENCES \`gebruikers\`(\`id\`) ON DELETE CASCADE,
        FOREIGN KEY (\`naar_id\`) REFERENCES \`gebruikers\`(\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    console.log('✅ MySQL Database verbonden & tabellen zijn klaar!');
    return db;
  } catch (err) {
    db = null;
    laatsteDbFout = err.code || err.message;
    console.warn(`⚠️ Database-verbinding mislukt met ${dbConfig.host}:${dbConfig.port}:`, err.code || '', err.message);
    return null;
  }
}
getDatabase();

// -----------------------------------------------------------------------------
// STAP 3: Inloggen & Registreren API Endpoints
// -----------------------------------------------------------------------------

function wachtwoordHasher(wachtwoord) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(wachtwoord, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function wachtwoordControle(wachtwoord, opgeslagenWachtwoord) {
  if (!opgeslagenWachtwoord) return false;

  if (!opgeslagenWachtwoord.startsWith('scrypt:')) {
    // Ondersteun bestaande accounts met een oud, ongehasht wachtwoord.
    const invoerBuffer = Buffer.from(wachtwoord);
    const opslagBuffer = Buffer.from(opgeslagenWachtwoord);
    return invoerBuffer.length === opslagBuffer.length &&
      crypto.timingSafeEqual(invoerBuffer, opslagBuffer);
  }

  const delen = opgeslagenWachtwoord.split(':');
  if (delen.length !== 3) return false;

  const [, salt, opgeslagenHash] = delen;
  const teControlerenHash = crypto.scryptSync(wachtwoord, salt, 64);
  const opgeslagenHashBuffer = Buffer.from(opgeslagenHash, 'hex');
  return teControlerenHash.length === opgeslagenHashBuffer.length &&
    crypto.timingSafeEqual(teControlerenHash, opgeslagenHashBuffer);
}

// Inlog-token: bewijst dat een verzoek echt van de ingelogde gebruiker komt.
// Het geheim staat in SESSIE_GEHEIM (Render) of in het bestand .sessie-geheim (lokaal).
const fs = require('fs');
function laadSessieGeheim() {
  if (process.env.SESSIE_GEHEIM) return process.env.SESSIE_GEHEIM;
  const bestand = path.join(__dirname, '.sessie-geheim');
  try {
    return fs.readFileSync(bestand, 'utf8').trim();
  } catch (e) {
    const nieuw = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(bestand, nieuw); } catch (_) { /* alleen in geheugen */ }
    return nieuw;
  }
}
const SESSIE_GEHEIM = laadSessieGeheim();

function maakToken(gebruikerId) {
  const handtekening = crypto.createHmac('sha256', SESSIE_GEHEIM).update(String(gebruikerId)).digest('hex');
  return `${gebruikerId}.${handtekening}`;
}

// Geeft het gebruikers-id terug als het token klopt, anders null
function controleerToken(token) {
  if (typeof token !== 'string') return null;
  const [id, handtekening] = token.split('.');
  if (!/^\d+$/.test(id || '') || !handtekening) return null;
  const verwacht = Buffer.from(maakToken(id).split('.')[1]);
  const gekregen = Buffer.from(handtekening);
  return verwacht.length === gekregen.length && crypto.timingSafeEqual(verwacht, gekregen)
    ? Number(id)
    : null;
}

// Alleen een afbeelding als data-URL accepteren (max. ~700 KB), anders geen foto
function geldigeFoto(foto) {
  return typeof foto === 'string' &&
    foto.length <= 700000 &&
    /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(foto)
    ? foto
    : null;
}

function geldigeGebruikersnaam(naam) {
  return typeof naam === 'string' &&
    naam.trim().length >= 3 &&
    naam.trim().length <= 50;
}

// REGISTREREN (Nieuw account aanmaken in MySQL)
app.post('/api/registreren', async (req, res) => {
  const gebruikersnaam = typeof req.body.gebruikersnaam === 'string'
    ? req.body.gebruikersnaam.trim()
    : '';
  const wachtwoord = typeof req.body.wachtwoord === 'string'
    ? req.body.wachtwoord
    : '';
  const foto = geldigeFoto(req.body.foto);

  if (!geldigeGebruikersnaam(gebruikersnaam)) {
    return res.status(400).json({
      success: false,
      fout: 'Kies een gebruikersnaam van minimaal 3 en maximaal 50 tekens.'
    });
  }

  if (wachtwoord.length < 3 || wachtwoord.length > 255) {
    return res.status(400).json({
      success: false,
      fout: 'Kies een wachtwoord van minimaal 3 tekens.'
    });
  }

  const database = await getDatabase();
  if (!database) {
    return res.status(503).json({
      success: false,
      code: 'MYSQL_OFFLINE',
      fout: dbOfflineTekst()
    });
  }

  try {
    // Controleer of de gebruikersnaam al bestaat
    const [bestaand] = await database.query(
      'SELECT id FROM gebruikers WHERE gebruikersnaam = ?',
      [gebruikersnaam]
    );

    if (bestaand.length > 0) {
      return res.status(400).json({ success: false, fout: 'Deze gebruikersnaam is al in gebruik!' });
    }

    // Voeg nieuwe gebruiker toe aan MySQL database
    const [result] = await database.query(
      'INSERT INTO gebruikers (gebruikersnaam, wachtwoord, elo, foto) VALUES (?, ?, 1200, ?)',
      [gebruikersnaam, wachtwoordHasher(wachtwoord), foto]
    );

    console.log(`👤 Nieuwe gebruiker geregistreerd in MySQL: ${gebruikersnaam}`);
    return res.json({
      success: true,
      gebruiker: {
        id: result.insertId,
        naam: gebruikersnaam,
        elo: 1200,
        gewonnen: 0,
        verloren: 0,
        remise: 0,
        foto: foto
      }
    });
  } catch (err) {
    console.error('MySQL Registratiefout:', err);
    db = null;
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({
        success: false,
        fout: 'Deze gebruikersnaam is al in gebruik!'
      });
    }
    return res.status(500).json({
      success: false,
      fout: err.code === 'ECONNREFUSED'
        ? dbOfflineTekst()
        : err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' ? 'MySQL reageert niet. Herstart MySQL in het XAMPP Control Panel.' : 'Database fout bij registreren.'
    });
  }
});

// INLOGGEN (Account controleren in MySQL)
app.post('/api/inloggen', async (req, res) => {
  const gebruikersnaam = typeof req.body.gebruikersnaam === 'string'
    ? req.body.gebruikersnaam.trim()
    : '';
  const wachtwoord = typeof req.body.wachtwoord === 'string'
    ? req.body.wachtwoord
    : '';

  if (!gebruikersnaam || !wachtwoord) {
    return res.status(400).json({ success: false, fout: 'Vul alle velden in.' });
  }

  const database = await getDatabase();
  if (!database) {
    return res.status(503).json({
      success: false,
      code: 'MYSQL_OFFLINE',
      fout: dbOfflineTekst()
    });
  }

  try {
    // Zoek de gebruiker op in de MySQL database
    const [rijen] = await database.query(
      'SELECT id, gebruikersnaam, wachtwoord, elo, gewonnen, verloren, remise, foto FROM gebruikers WHERE gebruikersnaam = ?',
      [gebruikersnaam]
    );

    // 1. Controleer eerst of het account überhaupt bestaat in de database
    if (rijen.length === 0) {
      return res.status(404).json({
        success: false,
        code: 'GEEN_ACCOUNT',
        fout: 'Dit account bestaat nog niet in de database! Meld je eerst aan.'
      });
    }

    // 2. Controleer of het wachtwoord klopt
    if (!wachtwoordControle(wachtwoord, rijen[0].wachtwoord)) {
      return res.status(401).json({
        success: false,
        code: 'FOUT_WACHTWOORD',
        fout: 'Onjuist wachtwoord ingevuld.'
      });
    }

    const g = rijen[0];
    if (!g.wachtwoord.startsWith('scrypt:')) {
      await database.query(
        'UPDATE gebruikers SET wachtwoord = ? WHERE id = ?',
        [wachtwoordHasher(wachtwoord), g.id]
      );
    }
    console.log(`🔑 Gebruiker succesvol ingelogd via MySQL: ${g.gebruikersnaam}`);
    return res.json({
      success: true,
      gebruiker: {
        id: g.id,
        naam: g.gebruikersnaam,
        elo: g.elo,
        gewonnen: g.gewonnen,
        verloren: g.verloren,
        remise: g.remise,
        foto: g.foto || null,
        token: maakToken(g.id)
      }
    });
  } catch (err) {
    console.error('MySQL Inlogfout:', err);
    db = null;
    return res.status(500).json({
      success: false,
      fout: err.code === 'ECONNREFUSED'
        ? dbOfflineTekst()
        : err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' ? 'MySQL reageert niet. Herstart MySQL in het XAMPP Control Panel.' : 'Database fout bij inloggen.'
    });
  }
});

// PROFIELFOTO WIJZIGEN OF VERWIJDEREN (alleen voor de ingelogde gebruiker zelf)
app.post('/api/profielfoto', async (req, res) => {
  const gebruikerId = controleerToken(req.body.token);
  if (!gebruikerId) {
    return res.status(401).json({
      success: false,
      code: 'NIET_INGELOGD',
      fout: 'Je sessie is verlopen. Log opnieuw in om je foto te wijzigen.'
    });
  }

  // foto: null = verwijderen, anders moet het een geldige afbeelding zijn
  const verwijderen = req.body.foto === null;
  const foto = verwijderen ? null : geldigeFoto(req.body.foto);
  if (!verwijderen && !foto) {
    return res.status(400).json({ success: false, fout: 'Ongeldige of te grote afbeelding.' });
  }

  const database = await getDatabase();
  if (!database) {
    return res.status(503).json({
      success: false,
      code: 'MYSQL_OFFLINE',
      fout: dbOfflineTekst()
    });
  }

  try {
    const [result] = await database.query('UPDATE gebruikers SET foto = ? WHERE id = ?', [foto, gebruikerId]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, fout: 'Account niet gevonden.' });
    }
    console.log(`🖼️ Profielfoto ${verwijderen ? 'verwijderd' : 'gewijzigd'} voor gebruiker #${gebruikerId}`);
    return res.json({ success: true, foto });
  } catch (err) {
    console.error('MySQL Fotofout:', err);
    return res.status(500).json({ success: false, fout: err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' ? 'MySQL reageert niet. Herstart MySQL in het XAMPP Control Panel.' : 'Database fout bij opslaan van de foto.' });
  }
});

// MIJN GEGEVENS: actuele ELO en statistieken van de ingelogde gebruiker
app.post('/api/ik', async (req, res) => {
  const gebruikerId = controleerToken(req.body.token);
  if (!gebruikerId) {
    return res.status(401).json({ success: false, code: 'NIET_INGELOGD', fout: 'Log opnieuw in.' });
  }
  const database = await getDatabase();
  if (!database) {
    return res.status(503).json({ success: false, code: 'MYSQL_OFFLINE', fout: dbOfflineTekst() });
  }
  try {
    const [rijen] = await database.query(
      'SELECT gebruikersnaam, elo, gewonnen, verloren, remise FROM gebruikers WHERE id = ?',
      [gebruikerId]
    );
    if (rijen.length === 0) {
      return res.status(404).json({ success: false, code: 'NIET_INGELOGD', fout: 'Account niet gevonden.' });
    }
    const g = rijen[0];
    return res.json({
      success: true,
      gebruiker: { naam: g.gebruikersnaam, elo: g.elo, gewonnen: g.gewonnen, verloren: g.verloren, remise: g.remise }
    });
  } catch (err) {
    console.error('Fout bij ophalen gegevens:', err);
    return res.status(500).json({ success: false, fout: 'Database fout.' });
  }
});

// GESCHIEDENIS: de laatste partijen van de ingelogde gebruiker (+ actuele stats)
app.post('/api/geschiedenis', async (req, res) => {
  const gebruikerId = controleerToken(req.body.token);
  if (!gebruikerId) {
    return res.status(401).json({ success: false, code: 'NIET_INGELOGD', fout: 'Log opnieuw in.' });
  }
  const database = await getDatabase();
  if (!database) {
    return res.status(503).json({ success: false, code: 'MYSQL_OFFLINE', fout: dbOfflineTekst() });
  }
  try {
    const [gebruikers] = await database.query(
      'SELECT gebruikersnaam, elo, gewonnen, verloren, remise FROM gebruikers WHERE id = ?',
      [gebruikerId]
    );
    if (gebruikers.length === 0) {
      return res.status(404).json({ success: false, code: 'NIET_INGELOGD', fout: 'Account niet gevonden.' });
    }
    const ik = gebruikers[0];
    const [rijen] = await database.query(
      'SELECT * FROM partijen WHERE wit = ? OR zwart = ? ORDER BY id DESC LIMIT 20',
      [ik.gebruikersnaam, ik.gebruikersnaam]
    );
    const partijen = rijen.map(p => {
      const kleur = p.wit === ik.gebruikersnaam ? 'wit' : 'zwart';
      const tegen = kleur === 'wit' ? 'zwart' : 'wit';
      return {
        tegenstander: p[tegen],
        tegenstanderElo: p[tegen + '_elo'],
        kleur,
        uitslag: p.uitslag === 'remise' ? 'remise' : p.uitslag === kleur ? 'winst' : 'verlies',
        punten: p[kleur + '_punten'],
        reden: p.reden,
        tijd: p.tijd_minuten,
        datum: p.gespeeld_op
      };
    });
    return res.json({
      success: true,
      partijen,
      gebruiker: { elo: ik.elo, gewonnen: ik.gewonnen, verloren: ik.verloren, remise: ik.remise }
    });
  } catch (err) {
    console.error('Fout bij ophalen geschiedenis:', err);
    return res.status(500).json({ success: false, fout: 'Database fout bij ophalen van de geschiedenis.' });
  }
});

// -----------------------------------------------------------------------------
// VRIENDEN: verzoeken sturen, accepteren, weigeren en vrienden verwijderen
// -----------------------------------------------------------------------------
// Controleert token en database; geeft { database, gebruikerId } terug of stuurt zelf een fout
async function vriendenStart(req, res) {
  const gebruikerId = controleerToken(req.body.token);
  if (!gebruikerId) {
    res.status(401).json({ success: false, code: 'NIET_INGELOGD', fout: 'Je sessie is verlopen. Log opnieuw in.' });
    return null;
  }
  const database = await getDatabase();
  if (!database) {
    res.status(503).json({ success: false, code: 'MYSQL_OFFLINE', fout: dbOfflineTekst() });
    return null;
  }
  return { database, gebruikerId };
}

function vriendenFout(res, err) {
  console.error('Fout bij vrienden:', err);
  return res.status(500).json({ success: false, fout: 'Database fout bij vrienden.' });
}

// Overzicht: vrienden, binnengekomen verzoeken en verstuurde verzoeken
app.post('/api/vrienden', async (req, res) => {
  const start = await vriendenStart(req, res);
  if (!start) return;
  const { database, gebruikerId: ik } = start;
  try {
    const [rijen] = await database.query(
      `SELECT v.id, v.status, v.van_id, g.gebruikersnaam AS naam, g.elo
         FROM vriendschappen v
         JOIN gebruikers g ON g.id = CASE WHEN v.van_id = ? THEN v.naar_id ELSE v.van_id END
        WHERE v.van_id = ? OR v.naar_id = ?
        ORDER BY g.gebruikersnaam`,
      [ik, ik, ik]
    );
    const persoon = r => ({ id: r.id, naam: r.naam, elo: r.elo });
    ruimUitnodigingenOp();
    const uitnodigingenVoorMij = [...uitnodigingen.values()]
      .filter(u => u.naarId === ik)
      .map(u => ({ id: u.id, naam: u.vanNaam, tijd: u.tijd }));
    return res.json({
      success: true,
      uitnodigingen: uitnodigingenVoorMij,
      vrienden: rijen.filter(r => r.status === 'vrienden').map(persoon),
      inkomend: rijen.filter(r => r.status === 'verzoek' && r.van_id !== ik).map(persoon),
      uitgaand: rijen.filter(r => r.status === 'verzoek' && r.van_id === ik).map(persoon)
    });
  } catch (err) {
    return vriendenFout(res, err);
  }
});

// Vriendverzoek sturen op gebruikersnaam
app.post('/api/vriendverzoek', async (req, res) => {
  const start = await vriendenStart(req, res);
  if (!start) return;
  const { database, gebruikerId: ik } = start;
  const naam = String(req.body.naam || '').trim();
  if (!naam) return res.status(400).json({ success: false, fout: 'Vul een gebruikersnaam in.' });

  try {
    const [gevonden] = await database.query(
      'SELECT id, gebruikersnaam FROM gebruikers WHERE LOWER(gebruikersnaam) = LOWER(?)',
      [naam]
    );
    if (gevonden.length === 0) {
      return res.status(404).json({ success: false, fout: `Er bestaat geen speler "${naam}".` });
    }
    const ander = gevonden[0];
    if (ander.id === ik) {
      return res.status(400).json({ success: false, fout: 'Je kunt jezelf geen vriendverzoek sturen.' });
    }

    const [bestaand] = await database.query(
      'SELECT id, van_id, status FROM vriendschappen WHERE (van_id = ? AND naar_id = ?) OR (van_id = ? AND naar_id = ?)',
      [ik, ander.id, ander.id, ik]
    );
    if (bestaand.length > 0) {
      const v = bestaand[0];
      if (v.status === 'vrienden') {
        return res.json({ success: false, fout: `Jij en ${ander.gebruikersnaam} zijn al vrienden.` });
      }
      if (v.van_id === ik) {
        return res.json({ success: false, fout: `Je hebt ${ander.gebruikersnaam} al een verzoek gestuurd.` });
      }
      // De ander had jou al een verzoek gestuurd: dan zijn jullie nu meteen vrienden
      await database.query("UPDATE vriendschappen SET status = 'vrienden' WHERE id = ?", [v.id]);
      return res.json({ success: true, vrienden: true, bericht: `Jij en ${ander.gebruikersnaam} zijn nu vrienden!` });
    }

    await database.query('INSERT INTO vriendschappen (van_id, naar_id) VALUES (?, ?)', [ik, ander.id]);
    console.log(`🤝 Vriendverzoek van #${ik} naar ${ander.gebruikersnaam}`);
    return res.json({ success: true, bericht: `Vriendverzoek gestuurd naar ${ander.gebruikersnaam}.` });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.json({ success: false, fout: 'Dit verzoek bestaat al.' });
    return vriendenFout(res, err);
  }
});

// Binnengekomen verzoek accepteren of weigeren
app.post('/api/vriendverzoek/reactie', async (req, res) => {
  const start = await vriendenStart(req, res);
  if (!start) return;
  const { database, gebruikerId: ik } = start;
  const id = Number(req.body.id);
  try {
    const [result] = req.body.accepteren
      ? await database.query("UPDATE vriendschappen SET status = 'vrienden' WHERE id = ? AND naar_id = ? AND status = 'verzoek'", [id, ik])
      : await database.query("DELETE FROM vriendschappen WHERE id = ? AND naar_id = ? AND status = 'verzoek'", [id, ik]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, fout: 'Dit verzoek bestaat niet meer.' });
    }
    return res.json({ success: true });
  } catch (err) {
    return vriendenFout(res, err);
  }
});

// Vriend verwijderen of een verstuurd verzoek intrekken
app.post('/api/vriend/verwijderen', async (req, res) => {
  const start = await vriendenStart(req, res);
  if (!start) return;
  const { database, gebruikerId: ik } = start;
  try {
    const [result] = await database.query(
      'DELETE FROM vriendschappen WHERE id = ? AND (van_id = ? OR naar_id = ?)',
      [Number(req.body.id), ik, ik]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, fout: 'Niet gevonden.' });
    }
    return res.json({ success: true });
  } catch (err) {
    return vriendenFout(res, err);
  }
});

// -----------------------------------------------------------------------------
// UITNODIGINGEN: een vriend uitdagen voor een partij
// -----------------------------------------------------------------------------
// Een uitnodiging verwijst naar een privékamer waarin de uitdager wacht.
// Ze staan alleen in het geheugen: ze zijn kort geldig (max. 10 minuten).
const uitnodigingen = new Map();
let volgendeUitnodigingId = 1;

function uitnodigingGeldig(u) {
  const leeftijd = Date.now() - u.aangemaakt;
  if (leeftijd > 10 * 60 * 1000) return false;
  const kamer = kamers.get(u.kamerId);
  // Uitdager is nog onderweg naar de kamer (max. 1 minuut), of zit er al te wachten
  if (!kamer) return !u.kamerGezien && leeftijd < 60 * 1000;
  return !!kamer.wachtendeSpeler && !kamer.spelerWit;
}

function ruimUitnodigingenOp() {
  for (const [id, u] of uitnodigingen) {
    if (!uitnodigingGeldig(u)) uitnodigingen.delete(id);
  }
}

// Vriend uitdagen: id = id van de vriendschap, tijd = 3, 5 of 10 minuten
app.post('/api/uitdagen', async (req, res) => {
  const start = await vriendenStart(req, res);
  if (!start) return;
  const { database, gebruikerId: ik } = start;
  const tijd = [3, 5, 10].includes(Number(req.body.tijd)) ? Number(req.body.tijd) : 10;
  try {
    const [rijen] = await database.query(
      `SELECT v.van_id, v.naar_id, ik.gebruikersnaam AS mijn_naam, ander.gebruikersnaam AS ander_naam
         FROM vriendschappen v
         JOIN gebruikers ik ON ik.id = ?
         JOIN gebruikers ander ON ander.id = CASE WHEN v.van_id = ? THEN v.naar_id ELSE v.van_id END
        WHERE v.id = ? AND v.status = 'vrienden' AND (v.van_id = ? OR v.naar_id = ?)`,
      [ik, ik, Number(req.body.id), ik, ik]
    );
    if (rijen.length === 0) {
      return res.status(404).json({ success: false, fout: 'Je kunt alleen je vrienden uitdagen.' });
    }
    const r = rijen[0];
    const anderId = r.van_id === ik ? r.naar_id : r.van_id;

    // Een oudere uitnodiging van jou aan deze vriend vervalt
    for (const [id, u] of uitnodigingen) {
      if (u.vanId === ik && u.naarId === anderId) uitnodigingen.delete(id);
    }

    let kamerId;
    do { kamerId = maakKamerId(); } while (kamers.has(kamerId));

    const u = {
      id: volgendeUitnodigingId++,
      vanId: ik,
      vanNaam: r.mijn_naam,
      naarId: anderId,
      tijd,
      kamerId,
      aangemaakt: Date.now(),
      kamerGezien: false
    };
    uitnodigingen.set(u.id, u);
    console.log(`⚔️ ${r.mijn_naam} daagt ${r.ander_naam} uit (${tijd} min, kamer ${kamerId})`);
    return res.json({ success: true, kamerId, tijd, naam: r.ander_naam });
  } catch (err) {
    return vriendenFout(res, err);
  }
});

// Uitnodiging accepteren (= naar de kamer gaan) of weigeren
app.post('/api/uitnodiging/reactie', async (req, res) => {
  const start = await vriendenStart(req, res);
  if (!start) return;
  const { database, gebruikerId: ik } = start;
  const u = uitnodigingen.get(Number(req.body.id));
  if (!u || u.naarId !== ik) {
    return res.status(404).json({ success: false, fout: 'Deze uitnodiging bestaat niet meer.' });
  }
  uitnodigingen.delete(u.id);
  if (!uitnodigingGeldig(u)) {
    return res.json({ success: false, fout: `De uitnodiging van ${u.vanNaam} is verlopen.` });
  }
  if (req.body.accepteren) {
    return res.json({ success: true, kamerId: u.kamerId, tijd: u.tijd });
  }

  // Geweigerd: laat het de wachtende uitdager meteen weten
  try {
    const [rijen] = await database.query('SELECT gebruikersnaam FROM gebruikers WHERE id = ?', [ik]);
    const kamer = kamers.get(u.kamerId);
    if (kamer?.wachtendeSpeler) {
      stuurBericht(kamer.wachtendeSpeler.ws, {
        type: 'uitnodigingGeweigerd',
        tekst: `${rijen[0]?.gebruikersnaam || 'Je vriend'} heeft je uitnodiging geweigerd.`
      });
    }
  } catch (err) {
    console.error('Fout bij weigeren uitnodiging:', err);
  }
  return res.json({ success: true });
});

// -----------------------------------------------------------------------------
// STAP 4: WebSocket-server koppelen aan de HTTP-server
// -----------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Kamers en wachtrijen
const kamers = new Map();
const wachtrijen = {
  3: [],
  5: [],
  10: [],
  0: []
};

// Functie om een unieke kamercode te maken van 6 tekens (bijv. "A7X9K2")
function maakKamerId() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// Veilig een JSON-bericht sturen naar een WebSocket client
function stuurBericht(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

// Bericht sturen naar BEIDE spelers in een kamer
function stuurNaarKamer(kamer, data) {
  if (kamer.spelerWit) stuurBericht(kamer.spelerWit.ws, data);
  if (kamer.spelerZwart) stuurBericht(kamer.spelerZwart.ws, data);
}

// ELO-formule (zoals bij de FIDE): K = 32, minimaal 100 ELO.
// score: 1 = gewonnen, 0.5 = remise, 0 = verloren. Geeft het aantal punten terug.
function eloVerschil(eigen, tegen, score) {
  if (eigen === null || tegen === null) return 0;
  const verwacht = 1 / (1 + Math.pow(10, (tegen - eigen) / 400));
  const nieuw = Math.max(100, Math.round(eigen + 32 * (score - verwacht)));
  return nieuw - eigen;
}

// ELO van spelers uit de database halen (null als de speler niet bestaat)
async function haalEloOp(namen) {
  const database = await getDatabase();
  if (!database) return {};
  try {
    const [rijen] = await database.query(
      `SELECT gebruikersnaam, elo FROM gebruikers WHERE gebruikersnaam IN (${namen.map(() => '?').join(', ')})`,
      namen
    );
    return Object.fromEntries(rijen.map(r => [r.gebruikersnaam, r.elo]));
  } catch (e) {
    return {};
  }
}

// Een partij afronden: ELO en statistieken bijwerken en de partij opslaan
// in de geschiedenis. winnaarKleur is 'wit', 'zwart' of null (remise).
// Wordt maar één keer per partij uitgevoerd.
async function beeindigSpel(kamer, winnaarKleur, reden) {
  if (!kamer || kamer.uitslagOpgeslagen || !kamer.spelerWit || !kamer.spelerZwart) return;
  kamer.uitslagOpgeslagen = true;

  const database = await getDatabase();
  if (!database) return;

  const witNaam = kamer.spelerWit.naam;
  const zwartNaam = kamer.spelerZwart.naam;
  try {
    // Actuele ELO uit de database (niet die van de browser, die kan verouderd zijn)
    const [rijen] = await database.query(
      'SELECT gebruikersnaam, elo FROM gebruikers WHERE gebruikersnaam IN (?, ?)',
      [witNaam, zwartNaam]
    );
    const eloVan = naam => rijen.find(r => r.gebruikersnaam === naam)?.elo ?? null;
    const witElo = eloVan(witNaam);
    const zwartElo = eloVan(zwartNaam);

    // Echte ELO-berekening: winnen van een sterkere speler levert meer op,
    // verliezen van een zwakkere speler kost meer. Remise kan ook punten geven/kosten.
    const scoreWit = !winnaarKleur ? 0.5 : winnaarKleur === 'wit' ? 1 : 0;
    const witPunten = eloVerschil(witElo, zwartElo, scoreWit);
    const zwartPunten = eloVerschil(zwartElo, witElo, 1 - scoreWit);

    // Gast of onbekende speler: geen ELO bijwerken
    const kolom = kleur => !winnaarKleur ? 'remise' : kleur === winnaarKleur ? 'gewonnen' : 'verloren';
    await database.query(`UPDATE gebruikers SET ${kolom('wit')} = ${kolom('wit')} + 1, elo = elo + ? WHERE gebruikersnaam = ?`, [witPunten, witNaam]);
    await database.query(`UPDATE gebruikers SET ${kolom('zwart')} = ${kolom('zwart')} + 1, elo = elo + ? WHERE gebruikersnaam = ?`, [zwartPunten, zwartNaam]);

    await database.query(
      'INSERT INTO partijen (wit, zwart, wit_elo, zwart_elo, wit_punten, zwart_punten, uitslag, reden, tijd_minuten) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [witNaam, zwartNaam, witElo, zwartElo, witPunten, zwartPunten, winnaarKleur || 'remise', reden, kamer.tijdMinuten || null]
    );
    console.log(`♟️ Partij opgeslagen: ${witNaam} (${witElo}${witPunten >= 0 ? '+' : ''}${witPunten}) - ${zwartNaam} (${zwartElo}${zwartPunten >= 0 ? '+' : ''}${zwartPunten}) (${winnaarKleur || 'remise'}, ${reden})`);

    // Beide spelers meteen hun nieuwe ELO laten zien
    const [nieuw] = await database.query(
      'SELECT gebruikersnaam, elo FROM gebruikers WHERE gebruikersnaam IN (?, ?)',
      [witNaam, zwartNaam]
    );
    const nieuwVan = naam => nieuw.find(r => r.gebruikersnaam === naam)?.elo ?? null;
    const stuurElo = (speler, punten, oud, tegenstander) => stuurBericht(speler.ws, {
      type: 'eloUpdate',
      oud,
      nieuw: nieuwVan(speler.naam),
      punten,
      tegenstanderElo: nieuwVan(tegenstander.naam)
    });
    if (witElo !== null) stuurElo(kamer.spelerWit, witPunten, witElo, kamer.spelerZwart);
    if (zwartElo !== null) stuurElo(kamer.spelerZwart, zwartPunten, zwartElo, kamer.spelerWit);
  } catch (e) {
    console.error('Fout bij opslaan van de partij:', e);
  }
}

// -----------------------------------------------------------------------------
// STAP 5: De schaakklok bijhouden
// -----------------------------------------------------------------------------
function startSchaakKlok(kamer) {
  if (kamer.klokInterval) clearInterval(kamer.klokInterval);

  kamer.klokInterval = setInterval(() => {
    if (kamer.spelAfgelopen) {
      clearInterval(kamer.klokInterval);
      return;
    }

    const beurt = kamer.schaakSpel.turn(); // 'w' of 'b'

    if (beurt === 'w') {
      kamer.tijdWit -= 1;
      if (kamer.tijdWit <= 0) {
        kamer.tijdWit = 0;
        kamer.spelAfgelopen = true;
        clearInterval(kamer.klokInterval);
        stuurNaarKamer(kamer, {
          type: 'spelEinde',
          reden: 'tijd',
          winnaar: 'zwart',
          tekst: 'Tijd is om! Zwart wint op de klok.'
        });
        beeindigSpel(kamer, 'zwart', 'tijd');
      }
    } else {
      kamer.tijdZwart -= 1;
      if (kamer.tijdZwart <= 0) {
        kamer.tijdZwart = 0;
        kamer.spelAfgelopen = true;
        clearInterval(kamer.klokInterval);
        stuurNaarKamer(kamer, {
          type: 'spelEinde',
          reden: 'tijd',
          winnaar: 'wit',
          tekst: 'Tijd is om! Wit wint op de klok.'
        });
        beeindigSpel(kamer, 'wit', 'tijd');
      }
    }

    // Stuur de actuele kloktijden elke seconde naar beide spelers
    stuurNaarKamer(kamer, {
      type: 'klokUpdate',
      tijdWit: kamer.tijdWit,
      tijdZwart: kamer.tijdZwart,
      beurt: beurt
    });
  }, 1000);
}

// -----------------------------------------------------------------------------
// STAP 6: Een nieuw spel starten tussen twee spelers
// -----------------------------------------------------------------------------
async function startNieuwSpel(kamerId, speler1, speler2, tijdMinuten) {
  const tijdSeconden = (tijdMinuten > 0 ? tijdMinuten : 10) * 60;

  // RANDOM KLEURVERDELING (50% kans op wit of zwart)
  const speler1IsWit = Math.random() < 0.5;
  const spelerWit = speler1IsWit ? speler1 : speler2;
  const spelerZwart = speler1IsWit ? speler2 : speler1;

  const schaakSpel = new Chess();

  const kamer = {
    id: kamerId,
    tijdMinuten: tijdMinuten,
    tijdWit: tijdSeconden,
    tijdZwart: tijdSeconden,
    spelerWit: spelerWit,
    spelerZwart: spelerZwart,
    schaakSpel: schaakSpel,
    spelAfgelopen: false,
    klokInterval: null
  };

  kamers.set(kamerId, kamer);

  spelerWit.ws.kamerId = kamerId;
  spelerWit.ws.kleur = 'wit';
  spelerZwart.ws.kamerId = kamerId;
  spelerZwart.ws.kleur = 'zwart';

  // Actuele ELO uit de database (niet wat de browser zegt)
  const elos = await haalEloOp([spelerWit.naam, spelerZwart.naam]);
  if (elos[spelerWit.naam] != null) spelerWit.elo = elos[spelerWit.naam];
  if (elos[spelerZwart.naam] != null) spelerZwart.elo = elos[spelerZwart.naam];

  // Bericht naar speler Wit
  stuurBericht(spelerWit.ws, {
    type: 'spelGestart',
    kamerId: kamerId,
    jouwKleur: 'wit',
    jouwElo: spelerWit.elo,
    tegenstanderNaam: spelerZwart.naam,
    tegenstanderElo: spelerZwart.elo,
    tijdWit: tijdSeconden,
    tijdZwart: tijdSeconden,
    fen: schaakSpel.fen()
  });

  // Bericht naar speler Zwart
  stuurBericht(spelerZwart.ws, {
    type: 'spelGestart',
    kamerId: kamerId,
    jouwKleur: 'zwart',
    jouwElo: spelerZwart.elo,
    tegenstanderNaam: spelerWit.naam,
    tegenstanderElo: spelerWit.elo,
    tijdWit: tijdSeconden,
    tijdZwart: tijdSeconden,
    fen: schaakSpel.fen()
  });

  startSchaakKlok(kamer);
}

// -----------------------------------------------------------------------------
// STAP 7: WebSocket-verbindingen afhandelen
// -----------------------------------------------------------------------------
wss.on('connection', (ws) => {
  ws.on('message', (ruwBericht) => {
    let bericht;
    try {
      bericht = JSON.parse(ruwBericht);
    } catch (e) {
      return;
    }

    if (bericht.naam) {
      ws.spelerNaam = bericht.naam;
      ws.spelerElo = bericht.elo || 1200;
    }

    // -------------------------------------------------------------------------
    // ACTIE: Matchmaking (3 min, 10 min, etc.)
    // -------------------------------------------------------------------------
    if (bericht.type === 'zoekSpel') {
      const gekozenTijd = parseInt(bericht.tijd, 10) || 10;
      const tijdSleutel = wachtrijen[gekozenTijd] !== undefined ? gekozenTijd : 10;
      const wachtrij = wachtrijen[tijdSleutel];

      while (wachtrij.length > 0 && wachtrij[0].ws.readyState !== WebSocket.OPEN) {
        wachtrij.shift();
      }

      if (wachtrij.length > 0) {
        const tegenstander = wachtrij.shift();
        const kamerId = maakKamerId();
        const huidigeSpeler = {
          ws: ws,
          naam: ws.spelerNaam || 'Speler 2',
          elo: ws.spelerElo || 1200
        };
        startNieuwSpel(kamerId, tegenstander, huidigeSpeler, tijdSleutel);
      } else {
        const wachtende = {
          ws: ws,
          naam: ws.spelerNaam || 'Speler 1',
          elo: ws.spelerElo || 1200
        };
        wachtrij.push(wachtende);
        ws.isAanHetWachten = tijdSleutel;

        stuurBericht(ws, {
          type: 'wachtenOpTegenstander',
          tijd: tijdSleutel,
          tekst: `Wachten op een tegenstander voor een ${tijdSleutel} minuten partij...`
        });
      }
    }

    // -------------------------------------------------------------------------
    // ACTIE: Kamercode maken of joinen
    // -------------------------------------------------------------------------
    else if (bericht.type === 'maakOfJoinKamer') {
      const kamerId = (bericht.kamerId || maakKamerId()).toUpperCase();
      const gekozenTijd = parseInt(bericht.tijd, 10) || 10;
      let kamer = kamers.get(kamerId);

      const speler = {
        ws: ws,
        naam: ws.spelerNaam || 'Gast',
        elo: ws.spelerElo || 1200
      };

      if (!kamer) {
        kamer = {
          id: kamerId,
          tijdMinuten: gekozenTijd,
          wachtendeSpeler: speler
        };
        kamers.set(kamerId, kamer);
        ws.kamerId = kamerId;
        for (const u of uitnodigingen.values()) {
          if (u.kamerId === kamerId) u.kamerGezien = true;
        }

        stuurBericht(ws, {
          type: 'kamerAangemaakt',
          kamerId: kamerId,
          tijd: gekozenTijd,
          tekst: `Kamer aangemaakt! Deel code "${kamerId}" of stuur de link naar een vriend.`
        });
      } else if (kamer.wachtendeSpeler && kamer.wachtendeSpeler.ws !== ws) {
        const speler1 = kamer.wachtendeSpeler;
        const speler2 = speler;
        startNieuwSpel(kamerId, speler1, speler2, kamer.tijdMinuten);
      }
    }

    // -------------------------------------------------------------------------
    // ACTIE: Een schaakzet doen
    // -------------------------------------------------------------------------
    else if (bericht.type === 'zet') {
      const kamer = kamers.get(ws.kamerId);
      if (!kamer || kamer.spelAfgelopen) return;

      const spelerKleur = ws.kleur;
      const beurt = kamer.schaakSpel.turn();

      if ((beurt === 'w' && spelerKleur !== 'wit') || (beurt === 'b' && spelerKleur !== 'zwart')) {
        stuurBericht(ws, { type: 'fout', melding: 'Het is niet jouw beurt!' });
        return;
      }

      const zetResultaat = kamer.schaakSpel.move({
        from: bericht.van,
        to: bericht.naar,
        promotion: bericht.promotie || 'q'
      });

      if (!zetResultaat) {
        stuurBericht(ws, { type: 'fout', melding: 'Dit is een ongeldige zet.' });
        return;
      }

      stuurNaarKamer(kamer, {
        type: 'zetGedaan',
        zet: zetResultaat,
        van: bericht.van,
        naar: bericht.naar,
        san: zetResultaat.san,
        fen: kamer.schaakSpel.fen(),
        beurt: kamer.schaakSpel.turn(),
        zettenGeschiedenis: kamer.schaakSpel.history()
      });

      if (kamer.schaakSpel.isGameOver()) {
        kamer.spelAfgelopen = true;
        clearInterval(kamer.klokInterval);

        let reden = 'onbekend';
        let winnaar = null;
        let tekst = 'Spel afgelopen!';

        if (kamer.schaakSpel.isCheckmate()) {
          reden = 'schaakmat';
          winnaar = spelerKleur;
          tekst = `Schaakmat! ${winnaar.toUpperCase()} heeft gewonnen!`;
          beeindigSpel(kamer, winnaar, 'schaakmat');
        } else if (kamer.schaakSpel.isDraw()) {
          reden = 'remise';
          tekst = 'Remise (gelijkspel)!';
          beeindigSpel(kamer, null, 'remise');
        }

        stuurNaarKamer(kamer, {
          type: 'spelEinde',
          reden: reden,
          winnaar: winnaar,
          tekst: tekst
        });
      }
    }

    // -------------------------------------------------------------------------
    // ACTIE: Chatbericht sturen
    // -------------------------------------------------------------------------
    else if (bericht.type === 'chat') {
      const kamer = kamers.get(ws.kamerId);
      if (!kamer) return;

      const afzenderNaam = ws.spelerNaam || (ws.kleur ? ws.kleur.toUpperCase() : 'Speler');

      stuurNaarKamer(kamer, {
        type: 'chat',
        afzender: afzenderNaam,
        kleur: ws.kleur,
        tekst: bericht.tekst
      });
    }

    // -------------------------------------------------------------------------
    // ACTIE: Opgeven
    // -------------------------------------------------------------------------
    else if (bericht.type === 'opgeven') {
      const kamer = kamers.get(ws.kamerId);
      if (!kamer || kamer.spelAfgelopen) return;

      kamer.spelAfgelopen = true;
      clearInterval(kamer.klokInterval);

      const opgevendeKleur = ws.kleur;
      const winnaar = opgevendeKleur === 'wit' ? 'zwart' : 'wit';
      const winnaarNaam = winnaar === 'wit' ? kamer.spelerWit?.naam : kamer.spelerZwart?.naam;

      beeindigSpel(kamer, winnaar, 'opgave');

      stuurNaarKamer(kamer, {
        type: 'spelEinde',
        reden: 'opgave',
        winnaar: winnaar,
        tekst: `${opgevendeKleur.toUpperCase()} heeft opgegeven. ${winnaar.toUpperCase()} (${winnaarNaam}) wint!`
      });
    }

    // -------------------------------------------------------------------------
    // ACTIE: Remise aanbieden
    // -------------------------------------------------------------------------
    else if (bericht.type === 'remiseAanbod') {
      const kamer = kamers.get(ws.kamerId);
      if (!kamer || kamer.spelAfgelopen) return;

      const tegenstanderWs = (ws === kamer.spelerWit?.ws) ? kamer.spelerZwart?.ws : kamer.spelerWit?.ws;
      stuurBericht(tegenstanderWs, {
        type: 'remiseAanbodOntvangen',
        vanKleur: ws.kleur,
        vanNaam: ws.spelerNaam || (ws.kleur === 'wit' ? 'Wit' : 'Zwart')
      });
    }

    // -------------------------------------------------------------------------
    // ACTIE: Remise accepteren of weigeren
    // -------------------------------------------------------------------------
    else if (bericht.type === 'remiseReactie') {
      const kamer = kamers.get(ws.kamerId);
      if (!kamer || kamer.spelAfgelopen) return;

      if (bericht.geaccepteerd) {
        kamer.spelAfgelopen = true;
        clearInterval(kamer.klokInterval);

        beeindigSpel(kamer, null, 'remise');

        stuurNaarKamer(kamer, {
          type: 'spelEinde',
          reden: 'remise',
          winnaar: null,
          tekst: 'Remise geaccepteerd! De partij is in gelijkspel geëindigd.'
        });
      } else {
        const tegenstanderWs = (ws === kamer.spelerWit?.ws) ? kamer.spelerZwart?.ws : kamer.spelerWit?.ws;
        stuurBericht(tegenstanderWs, {
          type: 'remiseGeweigerd',
          tekst: 'De tegenstander heeft het remise-aanbod geweigerd.'
        });
      }
    }
  });

  // Verbinding verbroken
  ws.on('close', () => {
    if (ws.isAanHetWachten !== undefined && wachtrijen[ws.isAanHetWachten]) {
      wachtrijen[ws.isAanHetWachten] = wachtrijen[ws.isAanHetWachten].filter(s => s.ws !== ws);
    }

    if (ws.kamerId && kamers.has(ws.kamerId)) {
      const kamer = kamers.get(ws.kamerId);

      if (!kamer.spelAfgelopen) {
        kamer.spelAfgelopen = true;
        if (kamer.klokInterval) clearInterval(kamer.klokInterval);

        const overgeblevenWs = (ws === kamer.spelerWit?.ws) ? kamer.spelerZwart?.ws : kamer.spelerWit?.ws;
        // Wie de partij verlaat verliest (alleen als de partij echt begonnen was)
        if (kamer.spelerWit && kamer.spelerZwart) {
          beeindigSpel(kamer, ws === kamer.spelerWit.ws ? 'zwart' : 'wit', 'verlaten');
        }
        stuurBericht(overgeblevenWs, {
          type: 'tegenstanderVerlaten',
          tekst: 'De tegenstander heeft de verbinding verbroken. Jij wint!'
        });
      }

      kamers.delete(ws.kamerId);
    }
  });
});

// -----------------------------------------------------------------------------
// STAP 8: Server starten
// -----------------------------------------------------------------------------
server.listen(PORT, () => {
  console.log(`===============================================`);
  console.log(` Schaakserver draait op: http://localhost:${PORT}`);
  console.log(` MySQL & WebSockets zijn actief!`);
  console.log(`===============================================`);
});
