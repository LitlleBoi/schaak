// =============================================================================
// ALGEMENE APP LOGICA MET MYSQL INTEGRATIE (app.js)
// =============================================================================
const $ = s => document.querySelector(s);
const LS = localStorage;

// -----------------------------------------------------------------------------
// STAP 0: Altijd via de Node-server (poort 3000) werken
// -----------------------------------------------------------------------------
// Inloggen, registreren en WebSockets bestaan alleen in server.js.
// Open je de site via XAMPP Apache (http://localhost/schaak/...) of als bestand,
// dan sturen we je automatisch door naar http://localhost:3000.
const NODE_POORT = '3000';
const isLokaal = ['localhost', '127.0.0.1', ''].includes(location.hostname);
if (isLokaal && (location.protocol === 'file:' || location.port !== NODE_POORT)) {
  const pagina = location.pathname.split('/').pop() || 'index.html';
  location.replace(`http://localhost:${NODE_POORT}/${pagina}${location.search}${location.hash}`);
}

// Veilig JSON ophalen van de server (geeft duidelijke fout als de server geen JSON terugstuurt)
async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  try {
    return await res.json();
  } catch (e) {
    return { success: false, fout: 'De server gaf geen geldig antwoord. Draait "npm start" (node server.js)?' };
  }
}

// Hulpfunctie om melding toasts onderaan te tonen
const melding = t => {
  const m = $('#melding');
  if (!m) return;
  m.textContent = t;
  m.classList.add('zie');
  setTimeout(() => m.classList.remove('zie'), 2200);
};

// -----------------------------------------------------------------------------
// STAP 1: Gebruikersprofiel ophalen (ALLEEN ALS ECHT INGELOGD)
// -----------------------------------------------------------------------------
const gebruiker = () => {
  try {
    const data = JSON.parse(LS.getItem('gebruiker'));
    if (data && data.naam) return data;
    return null;
  } catch (e) {
    return null;
  }
};

// -----------------------------------------------------------------------------
// STAP 2: Pagina-beveiliging (Je MOET ingelogd zijn voor spelen/vrienden/profiel)
// -----------------------------------------------------------------------------
const beveiligd = ['spelen', 'vrienden', 'profiel', 'chess'];
const pad = location.pathname.split('/').pop().replace('.html', '') || 'index';

// Als je naar een beveiligde pagina gaat zonder account -> direct naar login.html!
if (beveiligd.includes(pad) && !gebruiker()) {
  location.replace('login.html');
}

// -----------------------------------------------------------------------------
// STAP 3: Uitloggen knop
// -----------------------------------------------------------------------------
$('#uitloggen')?.addEventListener('click', e => {
  e.preventDefault();
  LS.removeItem('gebruiker');
  sessionStorage.removeItem('pasAangemeld');
  location.href = 'index.html';
});

// Wachtwoord tonen / verbergen (inlog- en aanmeldpagina)
document.querySelectorAll('[data-toon]').forEach(knop => {
  knop.addEventListener('click', () => {
    const veld = document.getElementById(knop.dataset.toon);
    if (!veld) return;
    const verborgen = veld.type === 'password';
    veld.type = verborgen ? 'text' : 'password';
    knop.textContent = verborgen ? 'Verberg' : 'Toon';
    knop.setAttribute('aria-label', verborgen ? 'Wachtwoord verbergen' : 'Wachtwoord tonen');
  });
});

// Aanmelden: foto kiezen, verkleinen tot max. 256x256 en voorbeeld tonen
// (verkleinen houdt de foto klein genoeg om in de database op te slaan)
let fotoData = null;
function verkleinFoto(bestand, max = 256) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(bestand);
    const img = new Image();
    img.onload = () => {
      const schaal = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * schaal);
      canvas.height = Math.round(img.height * schaal);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Ongeldige afbeelding')); };
    img.src = url;
  });
}
$('#foto')?.addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    fotoData = await verkleinFoto(f);
    const i = $('#voorbeeld');
    if (i) {
      i.src = fotoData;
      i.className = 'foto';
    }
  } catch (err) {
    fotoData = null;
    melding('Deze afbeelding kan niet gelezen worden');
  }
});

// -----------------------------------------------------------------------------
// STAP 4: Eerst aanmelden (Gegevens worden opgeslagen in MySQL database)
// -----------------------------------------------------------------------------
$('#aanmeldForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const d = new FormData(e.target);
  const gebruikersnaam = String(d.get('gebruiker') || '').trim();
  const wachtwoord = String(d.get('wachtwoord') || '');
  const foutEl = $('#fout');
  const knop = e.target.querySelector('button[type="submit"]');
  if (foutEl) foutEl.textContent = '';
  if (knop) knop.disabled = true;

  try {
    // Stuur gegevens naar backend om op te slaan in MySQL
    const data = await postJson('/api/registreren', { gebruikersnaam, wachtwoord, foto: fotoData });

    if (!data.success) {
      if (foutEl) foutEl.textContent = data.fout || 'Fout bij registreren.';
      return;
    }

    // Gegevens zijn succesvol in de MySQL database opgeslagen!
    // Bewaar tijdelijk de gebruikersnaam zodat we die kunnen voorinvullen op de inlogpagina
    sessionStorage.setItem('pasAangemeld', gebruikersnaam);

    // Stuur de speler door naar login.html om nu in te loggen met gebruikersnaam en wachtwoord!
    location.href = 'login.html?aangemeld=1';
  } catch (err) {
    console.error('Fout bij registreren:', err);
    if (foutEl) foutEl.textContent = `Kon de server niet bereiken (${location.host}). Draait "npm start"? Ververs daarna de pagina. [${err.message}]`;
  } finally {
    if (knop) knop.disabled = false;
  }
});

// -----------------------------------------------------------------------------
// STAP 5: Inloggen met gebruikersnaam en wachtwoord (gecontroleerd in MySQL)
// -----------------------------------------------------------------------------
$('#loginForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const d = new FormData(e.target);
  const gebruikersnaam = String(d.get('gebruiker') || '').trim();
  const wachtwoord = String(d.get('wachtwoord') || '');
  const foutEl = $('#fout');
  const knop = e.target.querySelector('button[type="submit"]');
  if (foutEl) foutEl.textContent = '';
  if (knop) knop.disabled = true;

  try {
    // Controleer inloggegevens in de MySQL database via de server
    const data = await postJson('/api/inloggen', { gebruikersnaam, wachtwoord });

    if (!data.success) {
      if (foutEl) {
        if (data.code === 'GEEN_ACCOUNT') {
          foutEl.innerHTML = `⚠️ ${data.fout} <br><a href="aanmelden.html" style="color:#ffd54a; text-decoration:underline; font-weight:bold;">Meld je hier direct aan</a>`;
        } else {
          foutEl.textContent = '❌ ' + (data.fout || 'Onjuiste gebruikersnaam of wachtwoord.');
        }
      }
      return;
    }

    // Succesvol ingelogd via MySQL! Bewaar de ingelogde sessie in localStorage
    // (de profielfoto komt mee uit de database)
    LS.setItem('gebruiker', JSON.stringify(data.gebruiker));

    // Ga door naar de speelpagina
    location.href = 'spelen.html';
  } catch (err) {
    console.error('Fout bij inloggen:', err);
    if (foutEl) foutEl.textContent = `Kon de server niet bereiken (${location.host}). Draait "npm start"? Ververs daarna de pagina. [${err.message}]`;
  } finally {
    if (knop) knop.disabled = false;
  }
});

// -----------------------------------------------------------------------------
// STAP 6: Speelpagina en Profielfuncties
// -----------------------------------------------------------------------------
const redenTekst = { schaakmat: 'schaakmat', tijd: 'op tijd', opgave: 'opgegeven', remise: 'remise', verlaten: 'verlaten' };
const pion = `<div class="pion"><img src="img/pion.png" alt=""></div>`;

function vulSpelen() {
  const g = gebruiker();
  // Als je niet bent ingelogd, ga naar login
  if (!g) {
    location.replace('login.html');
    return;
  }

  if ($('#geschiedenis')) laadGeschiedenis();

  // Privékamer aanmaken
  $('#maakKamerKnop')?.addEventListener('click', () => {
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    location.href = `chess.html?kamer=${code}&tijd=10`;
  });

  // Privékamer joinen
  $('#joinKamerKnop')?.addEventListener('click', () => {
    const code = ($('#kamerCodeInvoer')?.value || '').trim().toUpperCase();
    if (!code) {
      melding('Vul eerst een kamercode in');
      return;
    }
    location.href = `chess.html?kamer=${code}`;
  });
}

// -----------------------------------------------------------------------------
// STAP 7: Vrienden (verzoeken sturen, accepteren, weigeren, verwijderen)
// -----------------------------------------------------------------------------
const tekstRegel = t => `<p style="text-align:center; opacity:0.85;">${t}</p>`;

// Vriend-API aanroepen met het token van de ingelogde gebruiker
async function vriendApi(url, body = {}) {
  const g = gebruiker();
  if (!g?.token) return { success: false, code: 'NIET_INGELOGD', fout: 'Log opnieuw in.' };
  try {
    return await postJson(url, { ...body, token: g.token });
  } catch (e) {
    return { success: false, fout: 'Kon geen verbinding maken met de server.' };
  }
}

// Vriendverzoek sturen (vanuit het formulier of de geschiedenis)
async function stuurVriendverzoek(naam) {
  const data = await vriendApi('/api/vriendverzoek', { naam });
  melding(data.success ? data.bericht : data.fout);
  if (data.success) laadVrienden();
  return data.success;
}

const persoonRij = (p, knoppen) => `
  <div class="rij" style="align-items:center;">
    ${pion}
    <div class="info">
      <span style="font-size:15px;">${veilig(p.naam)} (${p.elo})</span>
      ${knoppen}
    </div>
  </div>`;

// Haalt vrienden, verzoeken en uitnodigingen op en vult de lijsten op de pagina
// en het uitroepteken (!) bij "Vrienden" in de menubalk
let vorigeVriendenData = '';
const geziene_uitnodigingen = new Set();
async function laadVrienden() {
  const data = await vriendApi('/api/vrienden');
  const vLijst = $('#vriendenLijst');
  const zLijst = $('#verzoekenLijst');
  if (!data.success) {
    if (vLijst) vLijst.innerHTML = tekstRegel(veilig(data.fout || 'Kon je vrienden niet laden.'));
    return;
  }

  // "!" in de menubalk als er een vriendverzoek of uitnodiging op je wacht
  const navLink = document.querySelector('.nav a[href="vrienden.html"]');
  const ietsNieuws = data.inkomend.length + data.uitnodigingen.length > 0;
  if (navLink) {
    navLink.innerHTML = 'Vrienden' + (ietsNieuws ? '<span class="nav-badge" title="Je hebt een vriendverzoek of uitnodiging">!</span>' : '');
  }

  // Nieuwe uitnodiging? Laat het meteen zien
  for (const u of data.uitnodigingen) {
    if (!geziene_uitnodigingen.has(u.id)) {
      geziene_uitnodigingen.add(u.id);
      melding(`⚔️ ${u.naam} daagt je uit voor een partij van ${u.tijd} min!`);
    }
  }

  // Alleen opnieuw tekenen als er iets veranderd is (anders springt je tijdkeuze terug)
  const nieuw = JSON.stringify(data);
  if (nieuw === vorigeVriendenData) return;
  vorigeVriendenData = nieuw;

  const opVriendenPagina = !!zLijst;
  const uitnodigingRijen = data.uitnodigingen.map(u => persoonRij({ naam: u.naam, elo: `${u.tijd} min` }, `
      <span style="color:#ffd54a; font-weight:bold;">⚔️ Daagt je uit!</span>
      <button class="klein" data-uitnodiging-ja="${u.id}">Spelen</button>
      <button class="klein" data-uitnodiging-nee="${u.id}" style="background:#9a3d3d; box-shadow:0 3px 0 #642828;">Weigeren</button>`)).join('');

  if (vLijst) {
    let html = data.vrienden.length === 0
      ? tekstRegel('Je hebt nog geen vrienden.')
      : data.vrienden.map(v => persoonRij(v, `
          <select class="klein" data-tijd-keuze aria-label="Speeltijd" style="width:100%; max-width:150px; font-size:15px; padding:5px 10px;">
            <option value="3">3 min</option>
            <option value="5">5 min</option>
            <option value="10" selected>10 min</option>
          </select>
          <button class="klein" data-uitdagen="${v.id}" data-naam="${veilig(v.naam)}">⚔️ Uitdagen</button>
          ${opVriendenPagina ? `<button class="klein" data-vriend-weg="${v.id}" data-naam="${veilig(v.naam)}" style="background:#7a6a4a; box-shadow:0 3px 0 #4d4020;">Verwijderen</button>` : ''}`)).join('');
    // Op de speelpagina: uitnodigingen bovenaan en een verwijzing naar vriendverzoeken
    if (!opVriendenPagina) {
      if (data.inkomend.length) {
        html = tekstRegel(`<a href="vrienden.html" style="color:#ffd54a; font-weight:bold;">📨 ${data.inkomend.length} nieuw vriendverzoek${data.inkomend.length > 1 ? 'en' : ''}</a>`) + html;
      }
      html = uitnodigingRijen + html;
    }
    vLijst.innerHTML = html;
  }

  if (zLijst) {
    const inkomend = data.inkomend.map(v => persoonRij(v, `
      <button class="klein" data-verzoek-ja="${v.id}">Accepteren</button>
      <button class="klein" data-verzoek-nee="${v.id}" style="background:#9a3d3d; box-shadow:0 3px 0 #642828;">Weigeren</button>`)).join('');
    const uitgaand = data.uitgaand.map(v => persoonRij(v, `
      <span style="opacity:0.85;">Verzoek verstuurd</span>
      <button class="klein" data-vriend-weg="${v.id}" data-naam="">Intrekken</button>`)).join('');
    const alles = uitnodigingRijen + inkomend + uitgaand;
    zLijst.innerHTML = alles || tekstRegel('Geen openstaande verzoeken.');
  }
}

function vulVrienden() {
  if (!gebruiker()) return location.replace('login.html');
  $('#vriendForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const veld = $('#vriendNaam');
    const naam = veld.value.trim();
    if (!naam) return;
    if (await stuurVriendverzoek(naam)) veld.value = '';
  });
}

// Knoppen in de vriendenlijsten
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-verzoek-ja],[data-verzoek-nee],[data-vriend-weg],[data-uitdagen],[data-uitnodiging-ja],[data-uitnodiging-nee]');
  if (!b) return;
  b.disabled = true;
  let data;

  if (b.dataset.uitdagen) {
    // Vriend uitdagen: jij gaat in een privékamer wachten, je vriend krijgt een uitnodiging
    const tijd = b.closest('.info')?.querySelector('[data-tijd-keuze]')?.value || 10;
    data = await vriendApi('/api/uitdagen', { id: b.dataset.uitdagen, tijd });
    if (data.success) {
      location.href = `chess.html?kamer=${data.kamerId}&tijd=${data.tijd}&vriend=${encodeURIComponent(data.naam)}`;
      return;
    }
  } else if (b.dataset.uitnodigingJa || b.dataset.uitnodigingNee) {
    const accepteren = !!b.dataset.uitnodigingJa;
    data = await vriendApi('/api/uitnodiging/reactie', { id: b.dataset.uitnodigingJa || b.dataset.uitnodigingNee, accepteren });
    if (data.success && accepteren) {
      location.href = `chess.html?kamer=${data.kamerId}&tijd=${data.tijd}`;
      return;
    }
    if (data.success) melding('Uitnodiging geweigerd');
  } else if (b.dataset.verzoekJa || b.dataset.verzoekNee) {
    const accepteren = !!b.dataset.verzoekJa;
    data = await vriendApi('/api/vriendverzoek/reactie', { id: b.dataset.verzoekJa || b.dataset.verzoekNee, accepteren });
    if (data.success) melding(accepteren ? 'Vriendverzoek geaccepteerd 🎉' : 'Vriendverzoek geweigerd');
  } else {
    if (b.dataset.naam && !confirm(`${b.dataset.naam} verwijderen als vriend?`)) { b.disabled = false; return; }
    data = await vriendApi('/api/vriend/verwijderen', { id: b.dataset.vriendWeg });
    if (data.success) melding(b.dataset.naam ? 'Vriend verwijderd' : 'Verzoek ingetrokken');
  }
  if (!data.success) melding(data.fout || 'Er ging iets mis');
  b.disabled = false;
  laadVrienden();
});

// Echte geschiedenis ophalen uit de database (laatste 20 partijen)
const veilig = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function laadGeschiedenis() {
  const h = $('#geschiedenis');
  const g = gebruiker();
  const toon = tekst => { h.innerHTML = `<p style="text-align:center; opacity:0.85;">${tekst}</p>`; };
  if (!g?.token) return toon('Log opnieuw in om je geschiedenis te zien.');
  toon('Geschiedenis laden…');

  let data;
  try {
    data = await postJson('/api/geschiedenis', { token: g.token });
  } catch (e) {
    return toon('Kon de geschiedenis niet laden.');
  }
  if (!data.success) return toon(data.fout || 'Kon de geschiedenis niet laden.');

  // Actuele ELO en statistieken ook in de lokale sessie bijwerken
  LS.setItem('gebruiker', JSON.stringify({ ...gebruiker(), ...data.gebruiker }));
  toonMijnStats(data.gebruiker);

  if (data.partijen.length === 0) return toon('Je hebt nog geen partijen gespeeld.');

  h.innerHTML = data.partijen.map(p => {
    const teken = p.uitslag === 'winst' ? 'plus' : p.uitslag === 'verlies' ? 'min' : '';
    const symbool = p.uitslag === 'winst' ? '+' : p.uitslag === 'verlies' ? '−' : '=';
    const punten = p.punten > 0 ? `+${p.punten}` : p.punten < 0 ? `−${Math.abs(p.punten)}` : '±0';
    const datum = p.datum ? new Date(p.datum).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' }) : '';
    const uitslag = { winst: 'Gewonnen', verlies: 'Verloren', remise: 'Remise' }[p.uitslag];
    return `
      <div class="rij">
        <div class="gesch">
          <div class="pion" style="width:80px;height:80px">
            <img src="img/pion.png" style="width:44px" alt="">
          </div>
          <div class="punten">
            <span class="teken ${teken}" style="${teken ? '' : 'background:#ccc'}">${symbool}</span>
            ${punten}
          </div>
        </div>
        <div class="info">
          <span>${veilig(p.tegenstander)}${p.tegenstanderElo != null ? ` (${p.tegenstanderElo})` : ''}</span>
          <span style="font-size:13px; opacity:0.85;">${uitslag} (${redenTekst[p.reden] || p.reden}) · ${p.tijd || 10} min als ${p.kleur} · ${datum}</span>
          <button class="klein" data-actie="rematch" data-tijd-rematch="${p.tijd || 10}">Rematch</button>
          <button class="klein" data-actie="verzoek" data-naam="${veilig(p.tegenstander)}">Vriendverzoek</button>
        </div>
      </div>
    `;
  }).join('');
}

// Klik events op tijd-knoppen (3 min, 10 min, etc.)
document.addEventListener('click', e => {
  const b = e.target.closest('[data-tijd],[data-actie]');
  if (!b) return;

  if (b.dataset.actie === 'verzoek') {
    stuurVriendverzoek(b.dataset.naam);
  } else if (b.dataset.actie === 'rematch') {
    location.href = 'chess.html?tijd=' + (b.dataset.tijdRematch || 10);
  } else if (b.dataset.tijd !== undefined) {
    location.href = 'chess.html?tijd=' + b.dataset.tijd;
  }
});

function vulProfiel() {
  const g = gebruiker();
  if (!g) {
    location.replace('login.html');
    return;
  }
  const pNaam = $('#pNaam');
  const pElo = $('#pElo');
  const pFoto = $('#pFoto');
  const pGewonnen = $('#pGewonnen');
  if (pNaam) pNaam.textContent = g.naam;
  toonMijnStats(g); // eerst de opgeslagen waarden, daarna ververst uit de database

  // Foto tonen (of de standaard pion als er geen foto is)
  const toonFoto = foto => {
    if (pFoto) {
      pFoto.src = foto || 'img/pion.png';
      pFoto.classList.toggle('foto', !!foto);
    }
    const weg = $('#fotoVerwijderKnop');
    if (weg) weg.hidden = !foto;
  };
  toonFoto(g.foto);

  // Nieuwe foto opslaan in de database en in de lokale sessie
  const slaFotoOp = async foto => {
    const huidig = gebruiker();
    if (!huidig?.token) {
      melding('Log opnieuw in om je foto te wijzigen');
      setTimeout(() => location.href = 'login.html', 1500);
      return;
    }
    try {
      const data = await postJson('/api/profielfoto', { token: huidig.token, foto });
      if (!data.success) {
        melding(data.fout || 'Foto opslaan mislukt');
        if (data.code === 'NIET_INGELOGD') setTimeout(() => location.href = 'login.html', 1500);
        return;
      }
      LS.setItem('gebruiker', JSON.stringify({ ...huidig, foto: data.foto }));
      toonFoto(data.foto);
      melding(data.foto ? 'Profielfoto opgeslagen ✅' : 'Profielfoto verwijderd');
    } catch (err) {
      melding('Kon geen verbinding maken met de server');
    }
  };

  $('#fotoWijzigKnop')?.addEventListener('click', () => $('#fotoWijzig')?.click());
  $('#fotoWijzig')?.addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = ''; // zelfde bestand later opnieuw kunnen kiezen
    if (!f) return;
    try {
      await slaFotoOp(await verkleinFoto(f));
    } catch (err) {
      melding('Deze afbeelding kan niet gelezen worden');
    }
  });
  $('#fotoVerwijderKnop')?.addEventListener('click', () => {
    if (confirm('Weet je zeker dat je je profielfoto wilt verwijderen?')) slaFotoOp(null);
  });
}

// -----------------------------------------------------------------------------
// STAP 8: Eigen ELO en statistieken altijd actueel (uit de database)
// -----------------------------------------------------------------------------
function toonMijnStats(s) {
  const zet = (sel, waarde) => { const el = $(sel); if (el && waarde != null) el.textContent = waarde; };
  zet('#mijnElo', s.elo);
  zet('#pElo', s.elo);
  zet('#pGewonnen', s.gewonnen ?? 0);
  zet('#pVerloren', s.verloren ?? 0);
  zet('#pRemise', s.remise ?? 0);
}

async function verversMijnStats() {
  const g = gebruiker();
  if (!g?.token) return;
  try {
    const data = await postJson('/api/ik', { token: g.token });
    if (!data.success) return;
    LS.setItem('gebruiker', JSON.stringify({ ...gebruiker(), ...data.gebruiker }));
    toonMijnStats(data.gebruiker);
  } catch (e) { /* offline: dan blijven de opgeslagen waarden staan */ }
}

if (gebruiker()) {
  toonMijnStats(gebruiker());
  verversMijnStats();
}

// Op elke pagina met menubalk: vrienden, verzoeken en uitnodigingen laden en
// elke 15 seconden verversen, zodat een nieuw verzoek of uitnodiging vanzelf verschijnt
if (gebruiker() && document.querySelector('.nav a[href="vrienden.html"]')) {
  laadVrienden();
  setInterval(() => { if (!document.hidden) laadVrienden(); }, 15000);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
