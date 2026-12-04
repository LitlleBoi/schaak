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
const vrienden = []; // nog geen echte vriendenlijst: geen nep-namen tonen
const redenTekst = { schaakmat: 'schaakmat', tijd: 'op tijd', opgave: 'opgegeven', remise: 'remise', verlaten: 'verlaten' };
const pion = `<div class="pion"><img src="img/pion.png" alt=""></div>`;
const tijdKnoppen = `
  <button class="klein" data-tijd="10">10 min</button>
  <button class="klein" data-tijd="5">5 min</button>
  <button class="klein" data-tijd="3">3 min</button>
`;

function vulSpelen() {
  const g = gebruiker();
  // Als je niet bent ingelogd, ga naar login
  if (!g) {
    location.replace('login.html');
    return;
  }

  const v = $('#vriendenLijst');
  if (v) {
    v.innerHTML = vrienden.length === 0
      ? '<p style="text-align:center; opacity:0.85;">Je hebt nog geen vrienden.</p>'
      : vrienden.map(f => `
      <div class="rij">
        ${pion}
        <div class="info">
          <span>${f.naam} (${f.elo})</span>
          ${tijdKnoppen}
        </div>
      </div>
    `).join('');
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
          <button class="klein" data-actie="verzoek">Vriendverzoek</button>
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
    melding('Vriendverzoek verstuurd');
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
  if (pElo) pElo.textContent = g.elo || 1200;
  if (pGewonnen) pGewonnen.textContent = g.gewonnen || 0;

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

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
