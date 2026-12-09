/**
 * Conector do Sistema de Lembretes — WhatsApp Web direto, sem Evolution API.
 *
 * O que este servidor faz:
 *  - Um cliente do WhatsApp Web por cliente do sistema (sessão separada).
 *  - Gera o QR Code REAL do WhatsApp Web ("Conectar um aparelho") por cliente.
 *  - Também conecta por CÓDIGO de pareamento (POST /client/:id/codigo):
 *    para quem só tem o celular e não consegue escanear o QR da própria
 *    tela — o código é digitado no WhatsApp > Aparelhos conectados >
 *    Conectar com número de telefone. Sem código falso: se o WhatsApp
 *    ainda não estiver pronto, responde 409 pedindo nova tentativa.
 *  - Lê conversas (nunca envia nada sozinho; ignora grupos; não relê a mesma
 *    mensagem duas vezes) e guarda as últimas mensagens lidas por cliente.
 *  - Envia mensagem SOMENTE quando chamado com chave de acesso e aprovado=true.
 *
 * O que ele NÃO faz:
 *  - Não inventa QR Code falso: sem sessão/QR do WhatsApp, responde
 *    status "desconectado" / "aguardando_qr" sem QR.
 *  - Não cria clientes reais: começa vazio. Cliente só existe depois de
 *    POST /clients com id + nome.
 *  - Não lê conversa sem autorização registrada do cliente (POST
 *    /client/:id/autorizar). Sem autorização, a leitura fica pausada.
 *
 * Limites honestos do plano free do Render (512 MB):
 *  - Chromium + whatsapp-web.js é pesado para 512 MB. Com 1 cliente funciona;
 *    com vários clientes ao mesmo tempo pode estourar a memória e reiniciar.
 *    Para 3-4 clientes pagando, subir para um plano pago / VPS é o caminho.
 *  - O Render free dorme após 15 min sem tráfego. O keep-alive (ver
 *    KEEP-ALIVE.md) pinga GET /health a cada 10 minutos para não dormir.
 *  - Sessões ficam em ./sessions (disco efêmero no free: se o serviço for
 *    recriado, é preciso escanear o QR de novo). Dados lidos ficam em
 *    ./data/*.json — faça backup antes de redeploy.
 *
 * Variáveis de ambiente (ver .env.example):
 *  CONNECTOR_KEY  chave de acesso do conector (obrigatória em produção)
 *  PORT           porta (o Render injeta a dele)
 *  CHROME_PATH    caminho do Chromium (no Docker: /usr/bin/chromium)
 *  DATA_DIR       pasta de dados (padrão ./data)
 *  SESSIONS_DIR   pasta de sessões (padrão ./sessions)
 *  MAX_CLIENTS    limite de clientes simultâneos (padrão 3 no free)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

// whatsapp-web.js é carregado com lazy require: se ele não estiver
// instalado ou falhar, o servidor continua no ar com status honesto
// ("whatsapp_indisponivel") em vez de cair ou inventar QR.
let WhatsAppClient = null;
let LocalAuth = null;
let WA_AVAILABLE = false;
try {
  const wa = require('whatsapp-web.js');
  WhatsAppClient = wa.Client;
  LocalAuth = wa.LocalAuth;
  WA_AVAILABLE = true;
} catch (err) {
  console.warn('[conector] whatsapp-web.js indisponível:', err.message);
  console.warn('[conector] Endpoints de QR/envio responderão com status, sem QR falso.');
}

let QRCode = null;
try {
  QRCode = require('qrcode');
} catch (err) {
  console.warn('[conector] qrcode indisponível:', err.message);
}

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 3000);
const CONNECTOR_KEY = process.env.CONNECTOR_KEY || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, 'sessions');
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS || 3);
const STARTED_AT = Date.now();

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Armazenamento simples em arquivo (sem Postgres no free — o Postgres free
// do Render expira em 30 dias). Um JSON por cliente; nada de dados reais
// inventados: o arquivo só nasce quando o cliente é cadastrado.
// ---------------------------------------------------------------------------
function clientFile(id) {
  return path.join(DATA_DIR, `cliente-${String(id).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

function loadClientRecord(id) {
  try {
    return JSON.parse(fs.readFileSync(clientFile(id), 'utf8'));
  } catch (_) {
    return null;
  }
}

function saveClientRecord(rec) {
  fs.writeFileSync(clientFile(rec.id), JSON.stringify(rec, null, 2), 'utf8');
}

function newClientRecord(id, nome, whatsapp) {
  return {
    id,
    nome: nome || id,
    // Número do cliente (só dígitos, ex.: "81997053323"). Usado pelo
    // pareamento por código; se vier sem DDI, o DDI 55 (Brasil) é
    // acrescentado na hora de pedir o código ao WhatsApp.
    whatsapp: whatsapp || null,
    criadoEm: new Date().toISOString(),
    // Leitura automática só depois de autorização registrada (LGPD).
    leituraAutorizada: false,
    leituraAutorizadaEm: null,
    mensagensLidas: [], // {id, de, para, texto, quando, grupo:false}
    idsLidos: [],
    ultimoQrEm: null,
  };
}

function listClientRecords() {
  return fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.startsWith('cliente-') && f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Normalização de número de telefone para o WhatsApp.
// Entrada: "81997053323", "(81) 99705-3323", "5581997053323", "+55 81 99705-3323".
// Saída: só dígitos com DDI, ex.: "5581997053323". Se vier sem DDI (10 ou
// 11 dígitos, formato brasileiro), acrescenta o DDI 55. Retorna null se
// não der para formar um número válido (menos de 10 dígitos).
// ---------------------------------------------------------------------------
function normalizePhone(numero) {
  const digitos = String(numero || '').replace(/\D/g, '');
  if (!digitos) return null;
  if (digitos.startsWith('55') && digitos.length >= 12) return digitos;
  if (digitos.length === 10 || digitos.length === 11) return `55${digitos}`;
  if (digitos.length >= 12) return digitos;
  return null;
}

// Espera o Puppeteer do whatsapp-web.js estar pronto para aceitar o
// pareamento. O requestPairingCode só funciona depois que o client foi
// inicializado (pupPage criado); chamar antes dá erro. Aguarda até
// `timeoutMs` e devolve true/false — nunca inventa código.
async function waitForClientReady(client, timeoutMs = 60000) {
  const inicio = Date.now();
  while (Date.now() - inicio < timeoutMs) {
    if (client && client.pupPage) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return Boolean(client && client.pupPage);
}

// Formata o código de pareamento como "XXXX-XXXX" quando vier com
// 8 caracteres alfanuméricos sem traço (o WhatsApp mostra assim).
function formatPairingCode(codigo) {
  const c = String(codigo || '').trim().toUpperCase();
  if (/^[A-Z0-9]{8}$/.test(c)) return `${c.slice(0, 4)}-${c.slice(4)}`;
  return c;
}

// ---------------------------------------------------------------------------
// Sessões WhatsApp em memória: { id, client, status, qr, qrEm, numero }
// status: "desconectado" | "aguardando_qr" | "conectado" | "whatsapp_indisponivel"
// ---------------------------------------------------------------------------
const sessions = new Map();

function getSession(id) {
  return sessions.get(id) || null;
}

function publicStatus(id) {
  const rec = loadClientRecord(id);
  if (!rec) return null;
  const s = getSession(id);
  return {
    cliente: id,
    nome: rec.nome,
    whatsapp: rec.whatsapp || null,
    status: s ? s.status : 'desconectado',
    numeroConectado: s && s.numero ? s.numero : null,
    leituraAutorizada: rec.leituraAutorizada,
    leituraAutorizadaEm: rec.leituraAutorizadaEm,
    mensagensLidas: rec.mensagensLidas.length,
    ultimoQrEm: s && s.qrEm ? s.qrEm : rec.ultimoQrEm,
    whatsappDisponivel: WA_AVAILABLE,
  };
}

function startWhatsApp(id) {
  if (!WA_AVAILABLE) {
    sessions.set(id, { status: 'whatsapp_indisponivel', qr: null, qrEm: null, numero: null });
    return sessions.get(id);
  }
  if (sessions.has(id) && sessions.get(id).client) return sessions.get(id);
  if (sessions.size >= MAX_CLIENTS && !sessions.has(id)) {
    throw new Error(`Limite de ${MAX_CLIENTS} clientes simultâneos no plano free atingido.`);
  }

  const session = { status: 'aguardando_qr', qr: null, qrEm: null, numero: null, client: null };
  sessions.set(id, session);

  const client = new WhatsAppClient({
    authStrategy: new LocalAuth({
      clientId: `lembretes-${id}`,
      dataPath: SESSIONS_DIR,
    }),
    puppeteer: {
      headless: true,
      executablePath: process.env.CHROME_PATH || undefined,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', // /dev/shm pequeno no free (512 MB)
        '--disable-gpu',
        '--single-process',
        '--no-zygote',
      ],
    },
  });
  session.client = client;

  client.on('qr', (qr) => {
    session.qr = qr;
    session.qrEm = new Date().toISOString();
    session.status = 'aguardando_qr';
    const rec = loadClientRecord(id);
    if (rec) {
      rec.ultimoQrEm = session.qrEm;
      saveClientRecord(rec);
    }
    console.log(`[conector] QR gerado para ${id} — escanear em até ~20s no WhatsApp > Aparelhos conectados.`);
  });

  client.on('ready', () => {
    session.status = 'conectado';
    session.qr = null;
    try {
      session.numero = client.info && client.info.wid ? client.info.wid.user : null;
    } catch (_) {
      session.numero = null;
    }
    console.log(`[conector] ${id} conectado${session.numero ? ` (${session.numero})` : ''}.`);
  });

  client.on('authenticated', () => {
    session.status = 'conectado';
    session.qr = null;
  });

  client.on('auth_failure', (msg) => {
    session.status = 'desconectado';
    session.qr = null;
    console.error(`[conector] falha de autenticação ${id}:`, msg);
  });

  client.on('disconnected', (reason) => {
    session.status = 'desconectado';
    session.qr = null;
    session.numero = null;
    console.warn(`[conector] ${id} desconectado:`, reason);
  });

  // Leitura automática: só com autorização registrada; ignora grupos;
  // nunca relê a mesma mensagem; nunca envia nada sozinho.
  client.on('message', async (msg) => {
    try {
      const rec = loadClientRecord(id);
      if (!rec || !rec.leituraAutorizada) return;
      if (!msg || msg.from === 'status@broadcast') return;
      const isGroup = String(msg.from || '').endsWith('@g.us');
      if (isGroup) return; // grupos são ignorados
      const msgId = msg.id && msg.id._serialized ? msg.id._serialized : `${msg.from}-${msg.timestamp}`;
      if (rec.idsLidos.includes(msgId)) return; // não reler
      const texto = (msg.body || '').slice(0, 2000);
      rec.idsLidos.push(msgId);
      if (rec.idsLidos.length > 500) rec.idsLidos = rec.idsLidos.slice(-500);
      rec.mensagensLidas.push({
        id: msgId,
        de: msg.from,
        para: msg.to || null,
        texto,
        quando: new Date((msg.timestamp || Date.now() / 1000) * 1000).toISOString(),
        grupo: false,
      });
      if (rec.mensagensLidas.length > 200) rec.mensagensLidas = rec.mensagensLidas.slice(-200);
      saveClientRecord(rec);
    } catch (err) {
      console.error(`[conector] erro ao registrar mensagem de ${id}:`, err.message);
    }
  });

  client.initialize().catch((err) => {
    session.status = 'desconectado';
    console.error(`[conector] erro ao iniciar WhatsApp de ${id}:`, err.message);
  });

  return session;
}

// ---------------------------------------------------------------------------
// Autenticação do conector (não é login de operador do painel).
// Sem CONNECTOR_KEY configurada, o servidor recusa /send e /clients e avisa.
// GET /health e GET / são públicos (só status, sem dados de clientes).
// ---------------------------------------------------------------------------
function requireKey(req, res, next) {
  if (!CONNECTOR_KEY) {
    return res.status(503).json({
      erro: 'CONNECTOR_KEY não configurada no servidor. Configure a variável no Render antes de usar.',
    });
  }
  const key = req.header('x-connector-key') || req.query.key;
  if (key !== CONNECTOR_KEY) {
    return res.status(401).json({ erro: 'Chave de acesso inválida.' });
  }
  return next();
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

// Keep-alive + health check do Render. Público e leve.
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    servico: 'conector-sistema-lembretes',
    uptimeSegundos: Math.floor((Date.now() - STARTED_AT) / 1000),
    whatsappDisponivel: WA_AVAILABLE,
    clientesCadastrados: listClientRecords().length,
    sessoesAtivas: sessions.size,
    agora: new Date().toISOString(),
  });
});

app.get('/', (req, res) => {
  res.json({
    servico: 'Conector do Sistema de Lembretes',
    versao: '1.0.0',
    whatsapp: 'WhatsApp Web direto — sem Evolution API',
    status: WA_AVAILABLE ? 'whatsapp-web.js carregado' : 'whatsapp-web.js indisponível (ver logs)',
    clientes: listClientRecords().map((r) => publicStatus(r.id)),
    endpoints: [
      'GET /health',
      'GET /status/:cliente',
      'GET /qr/:cliente',
      'GET /messages/:cliente',
      'POST /clients {id, nome, whatsapp}',
      'POST /client/:cliente/autorizar {consentimento:true}',
      'POST /client/:cliente/conectar',
      'POST /client/:cliente/codigo {numero?} — código de pareamento, sem QR',
      'POST /client/:cliente/desconectar',
      'POST /send {cliente, para, texto, aprovado:true}',
    ],
    aviso: 'Nada é enviado sem aprovação. QR só é real quando vem do WhatsApp Web.',
  });
});

// Lista de clientes (com chave). Começa vazia.
app.get('/clients', requireKey, (req, res) => {
  res.json({ clientes: listClientRecords().map((r) => publicStatus(r.id)) });
});

// Cadastrar cliente (espaço vazio, sem dados inventados).
// Aceita whatsapp (ex.: "81997053323" — guardado só com dígitos); o
// número é usado pelo pareamento por código (POST /client/:id/codigo).
app.post('/clients', requireKey, (req, res) => {
  const { id, nome, whatsapp } = req.body || {};
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ erro: 'Informe id do cliente (ex.: "cliente-01").' });
  }
  if (loadClientRecord(id)) {
    return res.status(409).json({ erro: 'Cliente já cadastrado.', cliente: publicStatus(id) });
  }
  let whatsappNormalizado = null;
  if (whatsapp !== undefined && whatsapp !== null && String(whatsapp).trim() !== '') {
    whatsappNormalizado = normalizePhone(whatsapp);
    if (!whatsappNormalizado) {
      return res.status(400).json({ erro: 'Número de WhatsApp inválido. Use DDD + número, ex.: "81997053323".' });
    }
  }
  const rec = newClientRecord(id.trim(), nome, whatsappNormalizado);
  saveClientRecord(rec);
  return res.status(201).json({ ok: true, cliente: publicStatus(id) });
});

// Status de um cliente.
app.get('/status/:cliente', requireKey, (req, res) => {
  const st = publicStatus(req.params.cliente);
  if (!st) return res.status(404).json({ erro: 'Cliente não encontrado.' });
  return res.json(st);
});

// Autorização de leitura (LGPD): registra que o cliente autorizou a leitura
// das conversas do WhatsApp dele, com data. Sem isso, a leitura fica pausada.
app.post('/client/:cliente/autorizar', requireKey, (req, res) => {
  const rec = loadClientRecord(req.params.cliente);
  if (!rec) return res.status(404).json({ erro: 'Cliente não encontrado.' });
  if (!req.body || req.body.consentimento !== true) {
    return res.status(400).json({ erro: 'Envie {consentimento:true} para autorizar a leitura.' });
  }
  rec.leituraAutorizada = true;
  rec.leituraAutorizadaEm = new Date().toISOString();
  saveClientRecord(rec);
  return res.json({ ok: true, cliente: publicStatus(req.params.cliente) });
});

// Inicia a sessão do WhatsApp Web de um cliente (gera QR real).
app.post('/client/:cliente/conectar', requireKey, (req, res) => {
  const rec = loadClientRecord(req.params.cliente);
  if (!rec) return res.status(404).json({ erro: 'Cliente não encontrado. Cadastre em POST /clients primeiro.' });
  try {
    const s = startWhatsApp(req.params.cliente);
    return res.json({ ok: true, cliente: publicStatus(req.params.cliente), status: s.status });
  } catch (err) {
    return res.status(503).json({ erro: err.message });
  }
});

// Código de pareamento do WhatsApp — alternativa ao QR para quem só
// tem o celular e não consegue escanear o QR da própria tela.
// Garante a sessão iniciada, espera o WhatsApp ficar pronto e pede o
// código real com client.requestPairingCode(numero). O código é digitado
// no celular em WhatsApp > Aparelhos conectados > Conectar um aparelho >
// "Conectar com número de telefone". Expira em poucos minutos: peça
// outro se vencer. NUNCA inventa código: se o WhatsApp ainda não estiver
// pronto, responde 409 pedindo nova tentativa; se a versão instalada do
// whatsapp-web.js não tiver requestPairingCode, responde 501 claro.
app.post('/client/:cliente/codigo', requireKey, async (req, res) => {
  const rec = loadClientRecord(req.params.cliente);
  if (!rec) return res.status(404).json({ erro: 'Cliente não encontrado. Cadastre em POST /clients primeiro.' });
  if (!WA_AVAILABLE) {
    return res.status(503).json({ erro: 'WhatsApp indisponível neste servidor (whatsapp-web.js não carregado).' });
  }
  // Número: do corpo da requisição, ou o guardado no cadastro do cliente.
  const numeroEntrada = (req.body && req.body.numero) || rec.whatsapp;
  const numero = normalizePhone(numeroEntrada);
  if (!numero) {
    return res.status(400).json({
      erro: 'Informe o número do WhatsApp do cliente (ex.: "81997053323" ou {"numero":"81997053323"}).',
    });
  }
  const s = getSession(req.params.cliente);
  if (s && s.status === 'conectado') {
    return res.status(409).json({
      erro: 'WhatsApp do cliente já está conectado. Para trocar de aparelho, desconecte e conecte de novo.',
      cliente: publicStatus(req.params.cliente),
    });
  }
  let session;
  try {
    session = startWhatsApp(req.params.cliente);
  } catch (err) {
    return res.status(503).json({ erro: err.message });
  }
  if (!session.client || typeof session.client.requestPairingCode !== 'function') {
    return res.status(501).json({
      erro: 'A versão instalada do whatsapp-web.js não tem requestPairingCode. Atualize a dependência (whatsapp-web.js ^1.27.0 ou mais recente) e faça novo deploy.',
    });
  }
  // O pareamento só funciona depois que o client foi inicializado
  // (Puppeteer/Chromium aberto). Aguardar até ~60 s; sem pressa falsa.
  const pronto = await waitForClientReady(session.client, 60000);
  if (!pronto) {
    return res.status(409).json({
      erro: 'WhatsApp ainda não está pronto. Aguarde alguns segundos e peça o código de novo.',
      cliente: publicStatus(req.params.cliente),
    });
  }
  if (session.status === 'conectado') {
    return res.status(409).json({
      erro: 'WhatsApp do cliente já está conectado.',
      cliente: publicStatus(req.params.cliente),
    });
  }
  try {
    const codigoBruto = await session.client.requestPairingCode(numero);
    const codigo = formatPairingCode(codigoBruto);
    if (!codigo) {
      return res.status(502).json({ erro: 'O WhatsApp não devolveu o código. Tente de novo em alguns segundos.' });
    }
    return res.json({
      ok: true,
      cliente: req.params.cliente,
      codigo,
      numero,
      instrucao: 'No celular: WhatsApp > Aparelhos conectados > Conectar um aparelho > "Conectar com número de telefone", digite o código. O código expira em poucos minutos — se vencer, peça outro.',
    });
  } catch (err) {
    return res.status(502).json({ erro: `Falha ao pedir o código ao WhatsApp: ${err.message}` });
  }
});

// Desconecta (logout) a sessão de um cliente.
app.post('/client/:cliente/desconectar', requireKey, async (req, res) => {
  const s = getSession(req.params.cliente);
  if (!s || !s.client) {
    return res.json({ ok: true, cliente: publicStatus(req.params.cliente), status: 'desconectado' });
  }
  try {
    await s.client.logout();
  } catch (_) {
    try { await s.client.destroy(); } catch (_) { /* sessão já caída */ }
  }
  sessions.delete(req.params.cliente);
  return res.json({ ok: true, cliente: publicStatus(req.params.cliente), status: 'desconectado' });
});

// QR Code REAL do cliente — ou status honesto, sem QR falso.
// O QR do WhatsApp expira em ~20 segundos: peça de novo se vencer.
app.get('/qr/:cliente', requireKey, async (req, res) => {
  const rec = loadClientRecord(req.params.cliente);
  if (!rec) return res.status(404).json({ erro: 'Cliente não encontrado.' });
  const s = getSession(req.params.cliente);
  if (!s) {
    return res.json({
      cliente: req.params.cliente,
      status: 'desconectado',
      qr: null,
      qrImagem: null,
      instrucao: 'Chame POST /client/:cliente/conectar primeiro. Nenhum QR foi gerado.',
    });
  }
  if (s.status === 'conectado') {
    return res.json({
      cliente: req.params.cliente,
      status: 'conectado',
      numeroConectado: s.numero,
      qr: null,
      qrImagem: null,
      instrucao: 'Já conectado. Para trocar de aparelho, desconecte e conecte de novo.',
    });
  }
  if (!s.qr) {
    return res.json({
      cliente: req.params.cliente,
      status: s.status,
      qr: null,
      qrImagem: null,
      instrucao: 'QR ainda não gerado pelo WhatsApp. Aguarde alguns segundos e peça de novo — sem QR falso.',
    });
  }
  let qrImagem = null;
  if (QRCode) {
    try {
      qrImagem = await QRCode.toDataURL(s.qr);
    } catch (_) {
      qrImagem = null;
    }
  }
  return res.json({
    cliente: req.params.cliente,
    status: 'aguardando_qr',
    qr: s.qr,
    qrImagem, // data:image/png;base64,... — mostrar como <img> no painel
    geradoEm: s.qrEm,
    instrucao: 'No celular: WhatsApp > Aparelhos conectados > Conectar um aparelho. O QR expira em ~20 segundos.',
  });
});

// Últimas mensagens LIDAS de um cliente (leitura, não envio).
app.get('/messages/:cliente', requireKey, (req, res) => {
  const rec = loadClientRecord(req.params.cliente);
  if (!rec) return res.status(404).json({ erro: 'Cliente não encontrado.' });
  const limite = Math.min(Number(req.query.limit || 50), 200);
  return res.json({
    cliente: req.params.cliente,
    leituraAutorizada: rec.leituraAutorizada,
    totalLidas: rec.mensagensLidas.length,
    mensagens: rec.mensagensLidas.slice(-limite),
    aviso: rec.leituraAutorizada
      ? 'Leitura automática ativa. Grupos são ignorados.'
      : 'Leitura pausada: sem autorização registrada do cliente.',
  });
});

// Enviar mensagem — SOMENTE com chave + aprovado=true.
// O painel do Sistema de Lembretes deve chamar este endpoint só depois que
// o operador aprovar o texto. Sem aprovado=true, nada é enviado.
app.post('/send', requireKey, async (req, res) => {
  const { cliente, para, texto, aprovado } = req.body || {};
  if (aprovado !== true) {
    return res.status(400).json({ erro: 'Envio bloqueado: envie {aprovado:true} depois que o operador aprovar o texto.' });
  }
  if (!cliente || !para || !texto) {
    return res.status(400).json({ erro: 'Informe cliente, para (número com DDI, ex.: 5581999999999) e texto.' });
  }
  const s = getSession(cliente);
  if (!s || s.status !== 'conectado' || !s.client) {
    return res.status(409).json({ erro: 'WhatsApp do cliente não está conectado. Conecte pelo QR (GET /qr/:cliente) ou pelo código de pareamento (POST /client/:cliente/codigo) primeiro.' });
  }
  const numero = String(para).replace(/\D/g, '');
  if (numero.length < 12) {
    return res.status(400).json({ erro: 'Número inválido. Use DDI + DDD + número, só dígitos (ex.: 5581999999999).' });
  }
  try {
    const chatId = `${numero}@c.us`;
    const enviada = await s.client.sendMessage(chatId, String(texto).slice(0, 4000));
    return res.json({ ok: true, cliente, para: numero, mensagemId: enviada && enviada.id ? enviada.id._serialized : null });
  } catch (err) {
    return res.status(502).json({ erro: `Falha ao enviar: ${err.message}` });
  }
});

app.use((req, res) => res.status(404).json({ erro: 'Rota não encontrada.', rota: req.path }));

app.listen(PORT, () => {
  console.log(`[conector] no ar na porta ${PORT}`);
  console.log(`[conector] whatsapp-web.js: ${WA_AVAILABLE ? 'disponível' : 'INDISPONÍVEL — QR/envio desativados'}`);
  console.log(`[conector] CONNECTOR_KEY: ${CONNECTOR_KEY ? 'configurada' : 'NÃO configurada — /send e /clients recusarão'}`);
  console.log(`[conector] keep-alive: GET /health a cada 10 min (ver KEEP-ALIVE.md)`);
});
