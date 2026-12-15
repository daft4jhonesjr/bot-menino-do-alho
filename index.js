// Polyfill exigido por pdfjs-dist / pdf-to-img em Node < 22 (Railway Node 18/20)
if (typeof Promise.withResolvers !== 'function') {
    Promise.withResolvers = function () {
        let resolve, reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    };
}

const qrcode = require('qrcode-terminal');
const QRCodeLib = require('qrcode');
const pdf = require('pdf-parse');
const { PDFDocument } = require('pdf-lib');
const PDFParser = require('pdf2json');
const { createWorker } = require('tesseract.js');
const fs = require('fs');
const { execFileSync } = require('child_process');
const axios = require('axios');
const FormData = require('form-data');
const cron = require('node-cron');
const path = require('path');
const os = require('os');
const http = require('http');
const pino = require('pino');

// Lazy: carrega só no fallback OCR (após polyfill acima)
function carregarPdfToImg() {
    return require('pdf-to-img').pdf;
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// ☁️ Render / Cloud: DATA_DIR aponta para o Disco Persistente (/data) quando configurado.
// Localmente, usa __dirname como fallback.
const DATA_DIR = process.env.DATA_DIR || __dirname;

// Sessão Baileys: prefere o volume persistente /data (Railway) quando ele existe.
const baseDataDir = fs.existsSync('/data') ? '/data' : (process.env.DATA_DIR || __dirname);
const authFolder = path.join(baseDataDir, 'auth_info_baileys');
const PASTA_AUTH_BAILEYS = authFolder;

try {
    fs.mkdirSync(authFolder, { recursive: true });
} catch (err) {
    console.warn('⚠️ Não foi possível preparar a pasta de sessão Baileys:', err.message);
}
console.log('📁 Diretório de sessão Baileys:', authFolder);

const CAMINHO_DADOS_FINANCEIROS = path.join(DATA_DIR, 'dados_financeiros.json');
const CAMINHO_WP_STATUS = path.join(DATA_DIR, 'wp_status.json');
const CAMINHO_QR_ATUAL = path.join(DATA_DIR, 'qr_current.json');

function gravarStatusWP(status) {
    try {
        fs.writeFileSync(CAMINHO_WP_STATUS, JSON.stringify({ status, ts: Date.now() }), 'utf-8');
    } catch (err) {
        console.warn('⚠️ Não foi possível gravar wp_status.json:', err.message);
    }
}

function gravarQRAtual(base64OrNull) {
    try {
        fs.writeFileSync(CAMINHO_QR_ATUAL, JSON.stringify({ qr: base64OrNull, ts: Date.now() }), 'utf-8');
    } catch (err) {
        console.warn('⚠️ Não foi possível gravar qr_current.json:', err.message);
    }
}

// ☁️ iCloud Drive — O Cofre (Fase 2)
const PASTA_ICLOUD = path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Backups_MeninoDoAlho');
const PASTA_ICLOUD_BOLETOS = path.join(PASTA_ICLOUD, 'boletos');
const PASTA_ICLOUD_NOTAS = path.join(PASTA_ICLOUD, 'notas');

[PASTA_ICLOUD, PASTA_ICLOUD_BOLETOS, PASTA_ICLOUD_NOTAS].forEach(p => {
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
});
console.log(`☁️ Cofre iCloud ativo: ${PASTA_ICLOUD}`);

// Telegram — Notificações de Sistema
const TELEGRAM_TOKEN = '8796139178:AAFZ33AFzR2biFHjjuocTBGjkYh0siISsJ0';
const TELEGRAM_CHAT_ID = '8508800710';

const enviarTelegram = async (mensagem) => {
    try {
        const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
        await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: mensagem, parse_mode: 'Markdown' })
        });
    } catch (err) {
        console.log("Erro ao enviar Telegram:", err);
    }
};

// ========================================================
// 🔌 CONEXÃO WHATSAPP — Baileys (sem Puppeteer/Chrome)
// ========================================================
let sock = null;
let botIniciando = false;
let reconexaoAgendada = null;
let tentativasReconexao = 0;
let geracaoConexao = 0;
let encerramentoSolicitado = false;
/** Estado em memória para o painel externo (sistema-menino-do-alho) */
let ultimoQrCodeDataUrl = null;
let statusConexao = 'desconectado'; // 'conectado' | 'qr_code' | 'desconectado' | 'reiniciando'
const startupTime = Math.floor(Date.now() / 1000);
const baileysLogger = pino({ level: 'silent' });
const BACKOFF_RECONEXAO_MS = [5000, 10000, 15000];

function nomeStatusBaileys(statusCode) {
    const mapa = {
        401: 'loggedOut',
        403: 'forbidden',
        408: 'connectionLost/timedOut',
        411: 'multideviceMismatch',
        428: 'connectionClosed',
        440: 'connectionReplaced',
        500: 'badSession',
        503: 'unavailableService',
        515: 'restartRequired'
    };
    if (statusCode == null) return 'desconhecido (queda de rede ou socket sem código)';
    return mapa[statusCode] || 'outro';
}

function atrasoReconexaoProgressivo() {
    const indice = Math.min(tentativasReconexao, BACKOFF_RECONEXAO_MS.length - 1);
    const atraso = BACKOFF_RECONEXAO_MS[indice];
    tentativasReconexao += 1;
    return atraso;
}

function agendarReconexao(atrasoMs, detalhe) {
    if (reconexaoAgendada) clearTimeout(reconexaoAgendada);
    console.warn(`🔄 Reconexão automática em ${Math.round(atrasoMs / 1000)}s — ${detalhe}`);
    reconexaoAgendada = setTimeout(() => {
        reconexaoAgendada = null;
        if (encerramentoSolicitado) return;
        gravarStatusWP('iniciando');
        iniciarBot().catch(err => {
            console.error('❌ Falha ao reconectar:', err.message);
            statusConexao = 'desconectado';
            gravarStatusWP('desconectado');
        });
    }, atrasoMs);
}

async function fecharSocketAnterior() {
    if (!sock) return;
    try {
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('creds.update');
        sock.ev.removeAllListeners('messages.upsert');
        sock.end(undefined);
    } catch (_) {
        // ignora — socket já pode estar morto
    }
    sock = null;
}

async function responderMensagem(jid, texto) {
    if (!sock || !jid) return;
    try {
        await sock.sendMessage(jid, { text: texto });
    } catch (err) {
        console.error('❌ Falha ao responder no WhatsApp:', err?.message || err);
    }
}

/**
 * Extrai texto de um PDF com 4 níveis de resiliência:
 * 1) sanitiza lixo antes de %PDF- + pdf-parse
 * 2) repara XRef via pdf-lib e tenta pdf-parse de novo
 * 3) fallback tolerante com pdf2json
 * 4) OCR Tesseract (somente se texto útil < 80 chars — PDF imagem)
 * Devolve { text, motor }.
 */
async function extrairTextoPdfResiliente(pdfBuffer) {
    let buffer = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);

    // Remove bytes/lixo antes da assinatura %PDF-
    const idx = buffer.indexOf('%PDF-');
    if (idx > 0) {
        console.log(`[PDF Reader] 🧹 Removendo ${idx} byte(s) de lixo antes de %PDF-`);
        buffer = buffer.subarray(idx);
    }

    const decodificarTextoPdf2json = (raw) => {
        const s = String(raw || '');
        try {
            return decodeURIComponent(s);
        } catch {
            // % isolado / sequência inválida → devolve bruto (ou só %XX válidos)
            try {
                return s.replace(/%[0-9A-Fa-f]{2}/g, (m) => {
                    try { return decodeURIComponent(m); } catch { return m; }
                });
            } catch {
                return s;
            }
        }
    };

    const extrairComPdf2json = (buf) => new Promise((resolve, reject) => {
        const parser = new PDFParser(null, 1);
        parser.on('pdfParser_dataError', (errData) => {
            const msg = errData?.parserError || errData?.message || errData || 'pdf2json error';
            reject(msg instanceof Error ? msg : new Error(String(msg)));
        });
        parser.on('pdfParser_dataReady', () => {
            try {
                const bruto = parser.getRawTextContent() || '';
                resolve(decodificarTextoPdf2json(bruto));
            } catch (e) {
                reject(e);
            }
        });
        try {
            parser.parseBuffer(buf);
        } catch (e) {
            reject(e);
        }
    });

    // Ignora "-----Page (0) Break-----" do pdf2json e conta só chars úteis
    const charsUteis = (t) => String(t || '')
        .replace(/-+Page\s*\(\d+\)\s*Break-+/gi, '')
        .replace(/\s+/g, '')
        .trim()
        .length;

    let ultimoTexto = '';
    let ultimoMotor = 'pdf-parse';

    // ── Nível 1: pdf-parse direto ───────────────────────────────────────────
    try {
        const data = await pdf(buffer);
        const t = data?.text || '';
        ultimoTexto = t;
        ultimoMotor = 'pdf-parse';
        if (charsUteis(t) >= 80) return { text: t, motor: 'pdf-parse' };
        console.log(`[PDF Reader] ⚠️ pdf-parse retornou pouco texto (${charsUteis(t)} chars úteis). Tentando reparar XRef com pdf-lib...`);
    } catch (errNivel1) {
        console.log(`[PDF Reader] ⚠️ pdf-parse falhou (${errNivel1.message}). Tentando reparar XRef com pdf-lib...`);
    }

    // ── Nível 2: reparo XRef com pdf-lib + pdf-parse ─────────────────────────
    try {
        const pdfDoc = await PDFDocument.load(buffer, {
            ignoreEncryption: true,
            updateMetadata: false
        });
        const repairedBytes = await pdfDoc.save({ useObjectStreams: false });
        const repairedBuffer = Buffer.from(repairedBytes);
        const data = await pdf(repairedBuffer);
        const t = data?.text || '';
        ultimoTexto = t;
        ultimoMotor = 'pdf-lib';
        if (charsUteis(t) >= 80) {
            console.log('[PDF Reader] ✅ PDF reparado com sucesso via pdf-lib!');
            return { text: t, motor: 'pdf-lib' };
        }
        console.log(`[PDF Reader] ⚠️ Reparo pdf-lib ainda sem texto útil (${charsUteis(t)} chars). Fallback pdf2json...`);
    } catch (errNivel2) {
        console.log(`[PDF Reader] ⚠️ Reparo pdf-lib falhou (${errNivel2.message}). Fallback pdf2json...`);
    }

    // ── Nível 3: fallback pdf2json ───────────────────────────────────────────
    try {
        const textoExtraido = await extrairComPdf2json(buffer);
        ultimoTexto = textoExtraido || '';
        ultimoMotor = 'pdf2json';
        if (charsUteis(textoExtraido) >= 80) {
            console.log(`[PDF Reader] ✅ Texto extraído via pdf2json (${charsUteis(textoExtraido)} chars úteis).`);
            return { text: textoExtraido || '', motor: 'pdf2json' };
        }
        console.log(`[PDF Reader] 🔍 PDF sem camada de texto detectado (${charsUteis(textoExtraido)} chars úteis). Iniciando OCR (Tesseract)...`);
    } catch (errNivel3) {
        console.log(`[PDF Reader] ⚠️ pdf2json falhou (${errNivel3.message}). Iniciando OCR (Tesseract)...`);
    }

    // ── Nível 4: OCR contingência (PDF rasterizado / Bradesco Net Empresa) ──
    try {
        const textoOcr = await extrairTextoPdfViaOcr(buffer);
        const amostra = String(textoOcr || '').replace(/\s+/g, ' ').slice(0, 150);
        console.log(`[PDF Reader] ✅ OCR concluído (${String(textoOcr || '').length} chars): ${amostra}`);
        return { text: textoOcr || '', motor: 'tesseract-ocr' };
    } catch (errNivel4) {
        console.error(`[PDF Reader] ❌ OCR falhou: ${errNivel4.message}`);
        // Não trava o fluxo: devolve o pouco que houver para o Raio-X / DESCONHECIDO
        return { text: ultimoTexto || '', motor: ultimoMotor };
    }
}

/**
 * PDF → PNG → Tesseract.
 * Tentativa A: pdftoppm (poppler-utils) — sem pdfjs/canvas.
 * Tentativa B: pdf-to-img (protegido pelo polyfill Promise.withResolvers).
 */
async function extrairTextoPdfViaOcr(pdfBuffer) {
    const buf = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
    let pngBuffers = [];

    // ── Tentativa A: pdftoppm nativo ─────────────────────────────────────────
    try {
        pngBuffers = renderPdfComPdftoppm(buf);
        if (pngBuffers.length) {
            console.log(`[PDF Reader] 🖼️ Render via pdftoppm (${pngBuffers.length} página(s)).`);
        }
    } catch (errPoppler) {
        console.log(`[PDF Reader] ⚠️ pdftoppm indisponível (${errPoppler.message}). Fallback pdf-to-img...`);
        pngBuffers = [];
    }

    // ── Tentativa B: pdf-to-img + polyfill ───────────────────────────────────
    if (!pngBuffers.length) {
        const pdfToImg = carregarPdfToImg();
        const doc = await pdfToImg(buf, { scale: 2.5 });
        try {
            const maxPaginas = Math.min(doc.length || 1, 2);
            for (let p = 1; p <= maxPaginas; p++) {
                pngBuffers.push(await doc.getPage(p));
            }
            console.log(`[PDF Reader] 🖼️ Render via pdf-to-img (${pngBuffers.length} página(s)).`);
        } finally {
            if (typeof doc.destroy === 'function') await doc.destroy();
        }
    }

    if (!pngBuffers.length) {
        throw new Error('Nenhuma página PNG gerada para OCR');
    }

    const partes = [];
    const worker = await createWorker(['por', 'eng']);
    try {
        for (const png of pngBuffers) {
            const { data: result } = await worker.recognize(png);
            if (result?.text) partes.push(result.text);
        }
    } finally {
        await worker.terminate();
    }

    return partes.join('\n');
}

/** Converte PDF → PNG com pdftoppm (poppler-utils). Retorna array de Buffers. */
function renderPdfComPdftoppm(pdfBuffer) {
    const stamp = Date.now();
    const tmpPdfPath = path.join(os.tmpdir(), `ocr_${stamp}.pdf`);
    const tmpPrefix = path.join(os.tmpdir(), `ocr_${stamp}_page`);
    const gerados = [];

    try {
        fs.writeFileSync(tmpPdfPath, pdfBuffer);
        execFileSync('pdftoppm', [
            '-png',
            '-r', '250',
            '-f', '1',
            '-l', '2',
            tmpPdfPath,
            tmpPrefix
        ], { stdio: ['ignore', 'pipe', 'pipe'] });

        // pdftoppm gera: prefix-1.png, prefix-2.png, …
        for (let i = 1; i <= 2; i++) {
            const candidato = `${tmpPrefix}-${i}.png`;
            if (fs.existsSync(candidato)) {
                gerados.push(candidato);
            }
        }
        // Alguns builds usam prefix-01.png
        if (!gerados.length) {
            for (const nome of fs.readdirSync(os.tmpdir())) {
                if (nome.startsWith(`ocr_${stamp}_page`) && nome.endsWith('.png')) {
                    gerados.push(path.join(os.tmpdir(), nome));
                }
            }
            gerados.sort();
        }

        return gerados.map((p) => fs.readFileSync(p));
    } finally {
        try { if (fs.existsSync(tmpPdfPath)) fs.unlinkSync(tmpPdfPath); } catch (_) {}
        for (const p of gerados) {
            try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
        }
        // Limpa PNGs restantes do prefixo
        try {
            for (const nome of fs.readdirSync(os.tmpdir())) {
                if (nome.startsWith(`ocr_${stamp}`)) {
                    try { fs.unlinkSync(path.join(os.tmpdir(), nome)); } catch (_) {}
                }
            }
        } catch (_) {}
    }
}

async function processarPdfRecebido(msg, buffer, nomeOriginal) {
    console.log('📄 PDF detectado! Iniciando triagem...');
    const jid = msg.key.remoteJid;

    try {
        const { text, motor } = await extrairTextoPdfResiliente(buffer);
        const textoLimpo = String(text || '').replace(/\s+/g, ' ').trim();

        const tipoDoc = identificarTipoDocumento(text);
        console.log(`🔎 Tipo identificado: ${tipoDoc}`);

        if (tipoDoc === 'DANFE') {
            const dados = extrairDadosNF(text, nomeOriginal);
            let avisoDuplicado = "";
            const pastaNotas = './notas';
            const pastaOriginais = './notas/originais';

            if (!fs.existsSync(pastaNotas)) fs.mkdirSync(pastaNotas, { recursive: true });
            if (!fs.existsSync(pastaOriginais)) fs.mkdirSync(pastaOriginais, { recursive: true });

            const caminhoOriginal = `${pastaOriginais}/${nomeOriginal}`;

            if (fs.existsSync(caminhoOriginal)) {
                console.log(`⚠️ Arquivo duplicado detectado: ${nomeOriginal}. Permitindo fluxo para testes.`);
                avisoDuplicado = "⚠️ *Aviso (Modo Teste):* Este arquivo já constava no sistema, mas os dados extraídos estão abaixo:\n\n";
            }

            fs.writeFileSync(caminhoOriginal, buffer);

            const nomeArquivo = sanitizarNome(`NF_${dados.numero}_${dados.emitente}.pdf`);
            const caminhoArquivo = `${pastaNotas}/${nomeArquivo}`;
            fs.writeFileSync(caminhoArquivo, buffer);

            enviarParaNuvem(caminhoArquivo, nomeArquivo, 'DANFE').catch(err => {
                console.error(`☁️ [Upload] ❌ Upload da DANFE falhou: ${err.message}`);
                enviarTelegram(`⚠️ *Menino do Alho:* Falha ao enviar DANFE para o painel!\nArquivo: ${nomeArquivo}\nErro: ${err.message}`).catch(() => {});
            });

            guardarNota(dados);
            copiarParaIcloud(caminhoArquivo, nomeArquivo, 'DANFE');

            const delayDANFE = Math.floor(Math.random() * 3000) + 3000;
            console.log(`⏳ Esperando ${delayDANFE}ms para parecer humano...`);

            setTimeout(() => {
                responderMensagem(jid, avisoDuplicado + `✅ *Nota Fiscal (DANFE) Recebida!*\n\n` +
                          `🏢 *Emitente:* ${dados.emitente}\n` +
                          `📦 *Destinatário:* ${dados.destinatario}\n` +
                          `📄 *Número:* ${dados.numero}\n` +
                          `💰 *Valor Total:* ${dados.valor}\n\n` +
                          `📂 Original e cópia arquivados.`);
            }, delayDANFE);

        } else if (tipoDoc === 'BOLETO') {
            const dados = await extrairDadosBoleto(text, nomeOriginal);
            let avisoDuplicado = "";
            const pastaBoletos = './boletos';
            const pastaOriginais = './boletos/originais';

            if (!fs.existsSync(pastaBoletos)) fs.mkdirSync(pastaBoletos, { recursive: true });
            if (!fs.existsSync(pastaOriginais)) fs.mkdirSync(pastaOriginais, { recursive: true });

            const caminhoOriginal = `${pastaOriginais}/${nomeOriginal}`;

            if (fs.existsSync(caminhoOriginal)) {
                console.log(`⚠️ Arquivo duplicado detectado: ${nomeOriginal}. Permitindo fluxo para testes.`);
                avisoDuplicado = "⚠️ *Aviso (Modo Teste):* Este arquivo já constava no sistema, mas os dados extraídos estão abaixo:\n\n";
            }

            fs.writeFileSync(caminhoOriginal, buffer);

            let dataNome = 'Data_Indefinida';
            if (dados.vencimento && dados.vencimento.includes('/')) {
                dataNome = dados.vencimento.split('/').reverse().join('-');
            }

            const nomeArquivo = sanitizarNome(`${dataNome}_${dados.beneficiario}_NF${dados.nf}.pdf`);
            const caminhoArquivo = `${pastaBoletos}/${nomeArquivo}`;
            fs.writeFileSync(caminhoArquivo, buffer);

            enviarParaNuvem(caminhoArquivo, nomeArquivo, 'BOLETO').catch(err => {
                console.error(`☁️ [Upload] ❌ Upload do BOLETO falhou: ${err.message}`);
                enviarTelegram(`⚠️ *Menino do Alho:* Falha ao enviar Boleto para o painel!\nArquivo: ${nomeArquivo}\nErro: ${err.message}`).catch(() => {});
            });

            guardarBoleto(dados);
            copiarParaIcloud(caminhoArquivo, nomeArquivo, 'BOLETO');

            const delayBoleto = Math.floor(Math.random() * 3000) + 3000;
            console.log(`⏳ Esperando ${delayBoleto}ms para parecer humano...`);

            setTimeout(() => {
                responderMensagem(jid, avisoDuplicado + `✅ *Boleto Processado!*\n\n` +
                          `🛒 *Pagador:* ${dados.pagador}\n` +
                          `💰 *Beneficiário:* ${dados.beneficiario}\n` +
                          `💵 *Valor:* R$ ${dados.valor}\n` +
                          `📅 *Vencimento:* ${dados.vencimento}\n` +
                          `📝 *NF Ref:* ${dados.nf}\n\n` +
                          `📂 Original e cópia arquivados.`);
            }, delayBoleto);
        } else {
            console.log('⚠️ Documento não reconhecido como Boleto ou DANFE.');
            console.log(`[RAIO-X DESCONHECIDO] Motor: ${motor} | Tamanho texto: ${String(text || '').length} chars`);
            console.log(`[RAIO-X TEXTO BRUTO]: ${JSON.stringify(String(text || '').slice(0, 600))}`);
            const amostra = textoLimpo.slice(0, 350) || '(VAZIO - PDF pode ser imagem escaneada sem camada de texto)';
            await responderMensagem(
                jid,
                '⚠️ Recebi o PDF, mas não identifiquei se é Boleto ou Nota Fiscal.\n\n' +
                '🔍 *Diagnóstico de Leitura:*\n' +
                `• Motor: ${motor} (${String(text || '').length} caracteres)\n` +
                '• Amostra extraída:\n' +
                `\`${amostra}\``
            );
        }

    } catch (err) {
        console.error('❌ Erro ao processar:', err?.message || err);
        if (err?.stack) console.error(err.stack);
        await responderMensagem(jid, '❌ Ocorreu um erro ao ler esse arquivo.');
    }
}

async function iniciarBot() {
    if (botIniciando) {
        console.warn('⚠️ iniciarBot() já em andamento — ignorando chamada duplicada.');
        return;
    }
    botIniciando = true;

    try {
        const {
            default: makeWASocket,
            useMultiFileAuthState,
            downloadMediaMessage,
            DisconnectReason,
            fetchLatestBaileysVersion
        } = await import('@whiskeysockets/baileys');
        const { Boom } = await import('@hapi/boom');

        // Fecha socket anterior antes de criar um novo (evita erro 440 Connection Replaced)
        await fecharSocketAnterior();

        if (reconexaoAgendada) {
            clearTimeout(reconexaoAgendada);
            reconexaoAgendada = null;
        }
        const geracaoAtual = ++geracaoConexao;

        const { state, saveCreds } = await useMultiFileAuthState(PASTA_AUTH_BAILEYS);

        // Versão dinâmica do protocolo — evita rejeição 405 da Meta
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`📦 Baileys WA version: ${version.join('.')} (latest: ${isLatest})`);
        console.log('⚙️ Socket: browser=Ubuntu/Chrome/20.0.04 | markOnlineOnConnect=false | syncFullHistory=false | connectTimeoutMs=60000 | keepAliveIntervalMs=25000');

        sock = makeWASocket({
            version,
            auth: state,
            logger: baileysLogger,
            printQRInTerminal: false,
            // Desktop Linux: identidade estável em container (Railway)
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            // Preserva o push no celular — sem conflito de presença com o aparelho principal
            markOnlineOnConnect: false,
            // Histórico completo estoura memória e estoura o timeout da sincronização inicial
            syncFullHistory: false,
            connectTimeoutMs: 60000,
            // Ping do WebSocket abaixo do idle do proxy do Railway / WhatsApp
            keepAliveIntervalMs: 25000
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            if (geracaoAtual !== geracaoConexao) return;

            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrcode.generate(qr, { small: true });
                console.log('📲 Por favor, escaneie o QR Code acima!');
                statusConexao = 'qr_code';
                gravarStatusWP('qr_code');
                try {
                    const base64 = await QRCodeLib.toDataURL(qr, { margin: 1, width: 300 });
                    ultimoQrCodeDataUrl = base64;
                    gravarQRAtual(base64);
                    console.log('🖼️ QR Code salvo para exibição no painel web.');
                } catch (err) {
                    console.warn('⚠️ Falha ao gerar QR base64:', err.message);
                }
            }

            if (connection === 'open') {
                if (reconexaoAgendada) {
                    clearTimeout(reconexaoAgendada);
                    reconexaoAgendada = null;
                }
                tentativasReconexao = 0;
                console.log('✅ Cliente WhatsApp (Baileys) conectado e pronto!');
                console.log('🤖 Bot Financeiro (Boletos & NFs) iniciado!');
                enviarTelegram('🟢 *Menino do Alho:* Sistema Iniciado e WhatsApp Conectado!');
                statusConexao = 'conectado';
                ultimoQrCodeDataUrl = null;
                gravarStatusWP('conectado');
                gravarQRAtual(null); // limpa o QR ao conectar
            }

            if (connection === 'close') {
                const erro = lastDisconnect?.error;
                const statusCode = (erro instanceof Boom)
                    ? erro.output?.statusCode
                    : (erro?.output?.statusCode ?? erro?.output?.payload?.statusCode ?? erro?.statusCode);

                const motivo = nomeStatusBaileys(statusCode);
                const detalhe = erro?.message || 'sem mensagem';
                console.warn(`🔌 Bot desconectado. Motivo: ${motivo} | statusCode: ${statusCode ?? 'n/d'} | detalhe: ${detalhe}`);

                if (encerramentoSolicitado) {
                    console.warn('🔌 Encerramento do processo em andamento. Sessão mantida, sem reconexão.');
                    return;
                }

                // Reset remoto já vai recriar o socket (ou encerrar o processo, se limpou a sessão)
                if (statusConexao === 'reiniciando') {
                    console.warn('🔌 Desconexão durante reset remoto. A rotina de reset assume a reconexão.');
                    return;
                }

                statusConexao = 'desconectado';
                ultimoQrCodeDataUrl = null;
                gravarStatusWP('desconectado');
                gravarQRAtual(null);

                // 401 = logout definitivo. Só nesse caso a sessão é inválida e precisa de QR novo.
                if (statusCode === DisconnectReason.loggedOut) {
                    console.error('🔒 Sessão encerrada (loggedOut / 401). Limpando a pasta de auth e gerando um novo QR.');
                    try {
                        await fecharSocketAnterior();
                    } catch (_) {
                        // socket já pode estar morto
                    }
                    try {
                        fs.rmSync(authFolder, { recursive: true, force: true });
                        console.log('🧹 Sessão Baileys apagada:', authFolder);
                    } catch (errLimpeza) {
                        console.warn('⚠️ Falha ao apagar sessão:', errLimpeza.message);
                    }
                    limparPastasSessaoBaileys();

                    tentativasReconexao = 0;
                    statusConexao = 'qr_code';
                    ultimoQrCodeDataUrl = null;
                    gravarStatusWP('qr_code');
                    gravarQRAtual(null);

                    agendarReconexao(3000, 'logout 401 — novo QR no painel, sem limpeza manual');
                    return;
                }

                if (statusCode === DisconnectReason.connectionReplaced) {
                    console.error('🚫 statusCode 440 (connectionReplaced). Sessão preservada; reconectando com backoff.');
                } else if (statusCode === DisconnectReason.restartRequired) {
                    console.warn('♻️ statusCode 515 (restartRequired). WhatsApp pediu restart; sessão preservada.');
                } else if (statusCode === DisconnectReason.badSession) {
                    console.warn('⚠️ statusCode 500 (badSession). Sessão preservada; reconectando com backoff.');
                }

                const atraso = atrasoReconexaoProgressivo();
                agendarReconexao(
                    atraso,
                    `sessão preservada | tentativa ${tentativasReconexao} | ${motivo} (${statusCode ?? 'n/d'})`
                );
            }
        });

        // ========================================================
        // 📨 MONITORAMENTO DE MENSAGENS (Baileys)
        // ========================================================
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            // Ignora sincronização de histórico antigo
            if (type !== 'notify') return;

            for (const msg of messages) {
                try {
                    // Blindagem: ignora mensagens enviadas pelo próprio bot/dono da conta
                    if (msg.key.fromMe) continue;

                    if (!msg.message) continue;

                    const ts = Number(msg.messageTimestamp || 0);
                    if (ts && ts < startupTime) continue;

                    const doc =
                        msg.message.documentMessage ||
                        msg.message.documentWithCaptionMessage?.message?.documentMessage;

                    if (!doc) continue;

                    const mimetype = doc.mimetype || '';
                    const fileName = doc.fileName || `documento_${Date.now()}.pdf`;
                    const ehPdf =
                        mimetype.includes('pdf') ||
                        fileName.toLowerCase().endsWith('.pdf');

                    if (!ehPdf) {
                        console.log(`ℹ️ Documento ignorado (não é PDF). Mimetype: ${mimetype} | Nome: ${fileName}`);
                        continue;
                    }

                    console.log('📎 PDF/Documento detectado. Mimetype:', mimetype, '| Nome:', fileName);

                    // Rate limit: atraso humano (2–4s) antes de baixar/processar, evita gatilho de spam
                    const delayHumano = Math.floor(Math.random() * 2000) + 2000;
                    console.log(`⏳ Aguardando ${delayHumano}ms (reação humana) antes de processar...`);
                    await delay(delayHumano);

                    let buffer;
                    try {
                        console.log('⬇️ Baixando mídia via Baileys downloadMediaMessage...');
                        buffer = await downloadMediaMessage(
                            msg,
                            'buffer',
                            {},
                            {
                                logger: baileysLogger,
                                reuploadRequest: sock.updateMediaMessage
                            }
                        );
                        console.log('✅ Download concluído. Bytes:', buffer?.length || 0);
                    } catch (error) {
                        console.error('❌ Erro ao baixar mídia:', error?.message || error);
                        if (error?.stack) console.error(error.stack);
                        continue;
                    }

                    if (!buffer || !buffer.length) {
                        console.warn('⚠️ downloadMediaMessage devolveu buffer vazio — ficheiro ignorado.');
                        continue;
                    }

                    await processarPdfRecebido(msg, buffer, fileName);
                } catch (err) {
                    console.error('❌ Erro no listener de mensagens:', err?.message || err);
                }
            }
        });
    } finally {
        botIniciando = false;
    }
}


gravarStatusWP('iniciando');
iniciarBot().catch(err => {
    console.error('❌ Erro fatal ao inicializar o bot:', err.message);
    console.error('');
    console.error('===================================================');
    console.error('  💡 SOLUÇÃO: Apague a sessão Baileys e reinicie');
    console.error('===================================================');
    console.error(`  rm -rf ${authFolder}`);
    console.error('  node index.js');
    console.error('===================================================');
    gravarStatusWP('desconectado');
    process.exit(1);
});

// ========================================================
// 🧠 CÉREBRO: Funções Auxiliares
// ========================================================

// ========================================================
// ☁️ UPLOAD PARA NUVEM — Bot → Flask (Render)
// ========================================================
// Configuração centralizada: defina API_URL, API_BOT_TOKEN e EMPRESA_ID no .env
// (ou nas variáveis de ambiente) para não depender de valores hardcoded.
const API_URL = process.env.API_URL || 'https://sistema-menino-do-alho.onrender.com';
const API_BOT_TOKEN = process.env.API_BOT_TOKEN || 'ALHO_BOT_SUPER_SECRETO_2026_XYZ';
const EMPRESA_ID = process.env.EMPRESA_ID || 1;

async function enviarParaNuvem(caminhoArquivo, nomeArquivo, tipoDoc) {
    const tipoEnvio = tipoDoc === 'DANFE' ? 'nfe' : 'boleto';
    const endpointCompleto = `${API_URL}/api/bot/upload`;

    // ────────────────────────────────────────────────────────────────
    // 🔍 PRÉ-DIAGNÓSTICO — imprime ANTES de qualquer chamada de rede
    // Esses logs são a primeira coisa a checar no Railway/Render/PM2.
    // ────────────────────────────────────────────────────────────────
    console.log('='.repeat(60));
    console.log(`☁️ [Upload] >>> INICIANDO ENVIO PARA O SERVIDOR <<<`);
    console.log(`☁️ [Upload] Arquivo  : ${nomeArquivo}`);
    console.log(`☁️ [Upload] Tipo     : ${tipoEnvio}`);
    console.log(`☁️ [Upload] URL alvo : ${endpointCompleto}`);
    console.log(`☁️ [Upload] Var API_URL      (env) : ${process.env.API_URL || '(não definida — usando fallback hardcoded)'}`);
    console.log(`☁️ [Upload] Token configurado?     : ${!!process.env.API_BOT_TOKEN} ${process.env.API_BOT_TOKEN ? '(via env)' : '(usando fallback hardcoded)'}`);
    console.log(`☁️ [Upload] Empresa ID             : ${EMPRESA_ID} ${process.env.EMPRESA_ID ? '(via env)' : '(usando fallback 1)'}`);
    console.log(`☁️ [Upload] Arquivo existe no disco: ${fs.existsSync(caminhoArquivo)}`);
    if (fs.existsSync(caminhoArquivo)) {
        const tamanho = fs.statSync(caminhoArquivo).size;
        console.log(`☁️ [Upload] Tamanho do arquivo     : ${tamanho} bytes${tamanho === 0 ? ' ⚠️ ARQUIVO VAZIO!' : ''}`);
    }
    console.log('='.repeat(60));
    // ────────────────────────────────────────────────────────────────

    try {
        const formData = new FormData();
        // MIME type explícito garante que o Flask aceite o arquivo como PDF
        formData.append('file', fs.createReadStream(caminhoArquivo), {
            filename: nomeArquivo,
            contentType: 'application/pdf',
        });
        formData.append('tipo', tipoEnvio);
        formData.append('nome', nomeArquivo);
        formData.append('empresa_id', EMPRESA_ID);

        console.log(`☁️ [Upload] 🚀 Disparando requisição POST para: ${endpointCompleto}`);

        const response = await axios.post(endpointCompleto, formData, {
            headers: {
                ...formData.getHeaders(),
                'X-API-KEY': API_BOT_TOKEN,
            },
            timeout: 90000, // 90 segundos (Render pode demorar a acordar)
        });

        const documentoId = response.data?.documento_id;
        const empresaId = response.data?.empresa_id;

        console.log(`☁️ [Upload] ✅ Resposta recebida! Status HTTP: ${response.status}`);
        console.log(`☁️ [Upload] Corpo da resposta: ${JSON.stringify(response.data)}`);
        console.log(`[BOT] Upload OK | Status: ${response.status} | Doc ID: ${documentoId} | Empresa ID: ${empresaId}`);

        if (documentoId) {
            console.log(`☁️ [Upload] 🎉 Documento registrado no banco com ID: ${documentoId} | Empresa ID: ${empresaId}`);
        } else {
            console.warn(`☁️ [Upload] ⚠️ Status 200 recebido MAS sem documento_id — o registro pode NÃO ter sido salvo no banco!`);
        }
    } catch (error) {
        // Captura códigos HTTP reais (400, 403, 503, etc.) quando o servidor respondeu
        if (error.response) {
            console.error(`☁️ [Upload] ❌ FALHA HTTP — status: ${error.response.status}`);
            console.error(`☁️ [Upload] ❌ Resposta do servidor: ${JSON.stringify(error.response.data)}`);
            const dicas = {
                400: '💡 400 Bad Request — MIME type rejeitado, campo "tipo" inválido ou arquivo corrompido.',
                403: '💡 403 Forbidden — API_BOT_TOKEN ausente ou incorreto no servidor (Render).',
                404: '💡 404 Not Found — Endpoint /api/bot/upload não existe ou Blueprint não registrado.',
                429: '💡 429 Too Many Requests — rate-limit atingido (10 req/min). Aguarde e tente novamente.',
                500: '💡 500 Internal Server Error — exceção não tratada no Flask. Veja os logs do Gunicorn.',
                503: '💡 503 Service Unavailable — API_BOT_TOKEN não configurado no ambiente do servidor.',
            };
            const dica = dicas[error.response.status] || `💡 Erro ${error.response.status} inesperado.`;
            console.error(`☁️ [Upload] ${dica}`);

        // ── Erro de rede (sem resposta do servidor) ──────────────────
        } else if (error.request) {
            const codigo = error.code || 'DESCONHECIDO';
            console.error(`☁️ [Upload] ❌ FALHA DE REDE — Nenhuma resposta recebida do servidor.`);
            console.error(`☁️ [Upload] URL tentada   : ${endpointCompleto}`);
            console.error(`☁️ [Upload] Código do erro: ${codigo}`);

            const dicasRede = {
                ECONNREFUSED : '💡 ECONNREFUSED — Servidor recusou a conexão. Está rodando? Porta correta?',
                ENOTFOUND    : '💡 ENOTFOUND — DNS falhou. Domínio não existe ou sem acesso à internet.',
                ECONNRESET   : '💡 ECONNRESET — Conexão derrubada pelo servidor no meio da transferência.',
                ETIMEDOUT    : '💡 ETIMEDOUT — Timeout de conexão. Servidor muito lento ou firewall bloqueando.',
                ECONNABORTED : '💡 ECONNABORTED — axios cancelou por timeout (90s excedido). Arquivo muito grande?',
                ERR_BAD_RESPONSE: '💡 ERR_BAD_RESPONSE — Resposta malformada do servidor (possível proxy ou 502).',
            };
            const dicaRede = dicasRede[codigo] || `💡 Erro de rede desconhecido (${codigo}). Verifique conectividade.`;
            console.error(`☁️ [Upload] ${dicaRede}`);

        // ── Erro interno do axios (antes de enviar) ──────────────────
        } else {
            console.error(`☁️ [Upload] ❌ FALHA INTERNA — Erro ao montar a requisição: ${error.message}`);
            if (error.stack) console.error(`☁️ [Upload] Stack: ${error.stack}`);
        }

        // Re-lança para o .catch() do chamador poder notificar via Telegram
        throw error;
    }
}

// Remove caracteres proibidos em nomes de arquivos (/ \ : * ? " < > |)
function sanitizarNome(nome) {
    if (!nome) return 'documento_sem_nome';
    return nome.replace(/[\/\\:*?"<>|]/g, '').replace(/\s+/g, '_');
}

function ehDanfeArmazemLacerda(text) {
    if (!text) return false;
    return text.includes('10.018.117/0001-56')
        || text.includes('10018117000156')
        || /ARMAZEM\s+LACERDA/i.test(text);
}

/** Remove acentos + espaços e upper — para match compacto (OCR/pdf2json fragmentado). */
function textoSemEspacosUpper(texto) {
    return String(texto || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, '')
        .toUpperCase();
}

/** OCR costuma trocar 0↔O em CNPJ/linha digitável — normaliza para dígitos. */
function normalizarOcrDigitos(texto) {
    return String(texto || '')
        .replace(/[Oo]/g, '0')
        .replace(/[Il|]/g, '1');
}

/** Boleto Armazém Lacerda / COREL — mesmo CNPJ da DANFE (com ou sem zero à esquerda). */
function ehBoletoArmazemLacerda(text) {
    if (!text) return false;
    const n = String(text).replace(/\s+/g, ' ');
    const compacto = textoSemEspacosUpper(text);
    const compactoDig = textoSemEspacosUpper(normalizarOcrDigitos(text));
    return n.includes('010.018.117/0001-56')
        || n.includes('10.018.117/0001-56')
        || n.includes('10018117000156')
        || compacto.includes('10018117000156')
        || compactoDig.includes('10018117000156')
        || compacto.includes('10.018.117/0001-56')
        || compacto.includes('010.018.117/0001-56')
        || compacto.includes('CORELCOMREPRESENTACOES')
        || compacto.includes('CORELCOMREPRESENT')
        || /COREL\s+COM\s+REPRESENTA/i.test(n);
}

function temMarcadoresBoletoArmazemLacerda(texto, textoSemEspacos) {
    const n = String(texto || '');
    const s = String(textoSemEspacos || textoSemEspacosUpper(texto));
    const sDig = textoSemEspacosUpper(normalizarOcrDigitos(n));
    return /Local\s+de\s+Pagamento/i.test(n)
        || /Ficha\s+de\s+Compensa[çc][ãa]o/i.test(n)
        || /Nosso\s+n[úu]mero/i.test(n)
        || /Valor\s+do\s+documento/i.test(n)
        || /BRADESCO/i.test(n)
        || /237-2/.test(n)
        || /2379\d/.test(n.replace(/[\s.]/g, ''))
        || /(?:\d[\s.]*){44,48}/.test(n)
        // Compacto (sem espaços) — OCR / pdf2json / O↔0
        || s.includes('LOCALDEPAGAMENTO')
        || s.includes('FICHADECOMPENSACAO')
        || s.includes('NOSSONUMERO')
        || s.includes('VALORDODOCUMENTO')
        || s.includes('BRADESCO')
        || s.includes('237-2')
        || s.includes('23793')
        || sDig.includes('23793')
        || /2379\d{10,}/.test(s)
        || /2379\d{10,}/.test(sDig);
}

function identificarTipoDocumento(text) {
    const texto = String(text || '');
    const textoLimpo = (texto || '').replace(/\s+/g, ' ').trim();
    const textoSemEspacos = textoSemEspacosUpper(texto);

    // ── BOLETO Armazém Lacerda / COREL (ANTES da DANFE pelo mesmo CNPJ) ───────
    // Match com e sem espaços (texto fragmentado / OCR).
    if (
        ehBoletoArmazemLacerda(texto)
        && temMarcadoresBoletoArmazemLacerda(textoLimpo, textoSemEspacos)
    ) {
        return 'BOLETO';
    }
    if (
        /2379\d(?:[\d.\s]{40,60})/.test(textoLimpo)
        || /2379\d{40,}/.test(textoSemEspacos)
        || textoSemEspacos.includes('23793')
    ) {
        return 'BOLETO';
    }

    if (texto.match(/DANFE|Nota Fiscal Eletrônica|Chave de acesso/i)) {
        return 'DANFE';
    }
    // ── Checagem adicional: emitentes/assinaturas conhecidas que geram DANFEs ──────────────
    // L A DE ASSIS MARITIMO DOS SANTOS SACOLAS: pode vir sem o termo "DANFE" explícito no
    // texto extraído pelo pdf-parse dependendo do layout da impressão.
    if (
        texto.includes('54.502.793/0001-76') ||
        texto.toUpperCase().includes('L A DE ASSIS') ||
        (texto.match(/NFe\s*N[ºo°]/i) && texto.match(/Chave\s*de\s*Acesso/i))
    ) {
        return 'DANFE';
    }
    // ARMAZEM LACERDA LTDA — CNPJ ou razão social (aceita quebras de linha entre as palavras)
    if (ehDanfeArmazemLacerda(texto)) {
        return 'DANFE';
    }
    // Verifica palavras comuns de boleto
    if (texto.match(/Boleto|Pagador|Beneficiário|Nosso Número|Linha Digitável|341-7|237-2/i)) {
        return 'BOLETO';
    }

    // Último gatilho compacto Lacerda/COREL antes de DESCONHECIDO (tolera OCR 0↔O)
    const textoSemEspacosDig = textoSemEspacosUpper(normalizarOcrDigitos(texto));
    const empresaLacerdaCompacta = textoSemEspacos.includes('10018117000156')
        || textoSemEspacosDig.includes('10018117000156')
        || textoSemEspacos.includes('10.018.117/0001-56')
        || textoSemEspacos.includes('010.018.117/0001-56')
        || textoSemEspacos.includes('CORELCOMREPRESENTACOES')
        || textoSemEspacos.includes('CORELCOMREPRESENT');
    const bancoCompacto = textoSemEspacos.includes('LOCALDEPAGAMENTO')
        || textoSemEspacos.includes('FICHADECOMPENSACAO')
        || textoSemEspacos.includes('NOSSONUMERO')
        || textoSemEspacos.includes('VALORDODOCUMENTO')
        || textoSemEspacos.includes('BRADESCO')
        || textoSemEspacos.includes('237-2')
        || textoSemEspacos.includes('23793')
        || textoSemEspacosDig.includes('23793')
        || /2379\d{10,}/.test(textoSemEspacos)
        || /2379\d{10,}/.test(textoSemEspacosDig);
    if (empresaLacerdaCompacta && bancoCompacto) {
        return 'BOLETO';
    }

    console.log('[Triagem Debug] Amostra texto:', textoLimpo.slice(0, 350));
    console.log('[Triagem Debug] Compacto:', textoSemEspacos.slice(0, 200));
    return 'DESCONHECIDO';
}

// ============================================================
// 🛍️  EXTRATOR ISOLADO — L A DE ASSIS SACOLAS (NF-e layout)
// ============================================================
function extrairDanfeAssisSacolas(text) {
    console.log('[Triagem] >>> Extrator isolado L A DE ASSIS SACOLAS ativado <<<');

    // 1. Número da NF — captura sequência de dígitos (ex: 0000000213) e remove zeros à esquerda
    let numero = 'SN';
    const matchNum = text.match(/N[ºo°][\s\.\:\-]*(\d{7,10})/i)
        || text.match(/N[ºo°]\s*(\d+)/i);
    if (matchNum) {
        numero = parseInt(matchNum[1], 10).toString(); // remove zeros à esquerda
    }

    // 2. Emitente — fixo pela assinatura CNPJ/nome
    const emitente = 'L A DE ASSIS MARITIMO DOS SANTOS SACOLAS LTDA';

    // 3. Destinatário — procura nome associado ao CNPJ 00.889.627/0001-45
    let destinatario = 'Não identificado';
    if (text.includes('00.889.627/0001-45') || text.toUpperCase().includes('BONTEMPO')) {
        destinatario = 'Bontempo Supermercado LTDA';
    } else {
        // Tentativa genérica: linha após DESTINATÁRIO/REMETENTE que contenha texto real
        const secMatch = text.match(
            /DESTINAT[AÁ]RIO\s*\/\s*REMETENTE([\s\S]{1,800}?)(?:C[AÁ]LCULO\s*DO\s*IMPOSTO|TRANSPORTADOR|DADOS\s*DO\s*PRODUTO)/i
        );
        if (secMatch) {
            const secao = secMatch[1];
            const matchNome = secao.match(/NOME\s*[\/|]\s*RAZ[ÃA]O\s*SOCIAL[\r\n]+([^\r\n]+)/i);
            if (matchNome) {
                let cand = matchNome[1].trim().replace(/^[\.\-\s\|]+|[\.\-\s\|]+$/g, '').replace(/\s{2,}/g, ' ');
                const mCNPJ = cand.match(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
                if (mCNPJ) cand = cand.split(mCNPJ[0])[0].trim();
                if (cand.length > 3 && /[A-Za-zÀ-ú]{3,}/.test(cand)) destinatario = cand;
            }
        }
    }

    // 4. Valor Total — busca no quadro CÁLCULO DO IMPOSTO / VALOR TOTAL DA NOTA
    let valor = '0,00';
    const matchValorCalc = text.match(/VALOR\s*TOTAL\s*DA\s*NOTA[\s\S]{1,60}?([1-9]\d{0,2}(?:\.\d{3})*,\d{2})/i);
    const matchValorTransp = text.match(/([1-9]\d{0,2}(?:\.\d{3})*,\d{2})[\s\r\n]*(?:0,00[\s\r\n]*)*TRANSPORTADOR/i);
    const matchValor5zeros = text.match(/(?:0,00){5}([1-9]\d{0,2}(?:\.\d{3})*,\d{2})/);
    if (matchValorCalc) {
        valor = matchValorCalc[1];
    } else if (matchValorTransp) {
        valor = matchValorTransp[1];
    } else if (matchValor5zeros) {
        valor = matchValor5zeros[1];
    } else {
        // Fallback: maior valor monetário no documento
        const todos = text.match(/([1-9]\d{0,2}(?:\.\d{3})*,\d{2})/g);
        if (todos && todos.length) {
            valor = todos.reduce((m, v) => {
                const parse = (s) => parseFloat(s.replace(/\./g, '').replace(',', '.'));
                return parse(v) > parse(m) ? v : m;
            });
        }
    }

    // 5. Chave de Acesso — 44 dígitos (com ou sem espaços de formatação)
    let chaveAcesso = '';
    const matchChave = text.match(/(\d[\d\s]{40,60}\d)/);
    if (matchChave) {
        chaveAcesso = matchChave[1].replace(/\s+/g, '');
        if (chaveAcesso.length !== 44) chaveAcesso = chaveAcesso.substring(0, 44);
    }

    console.log(`[Triagem] DANFE L A DE ASSIS detectada com sucesso | NF: ${numero} | Valor: ${valor}${chaveAcesso ? ' | Chave: ' + chaveAcesso : ''}`);

    return { numero, valor, emitente, destinatario };
}

// ============================================================
// 🏪  EXTRATOR ISOLADO — ARMAZEM LACERDA LTDA (DANFE)
// ============================================================
function extrairDanfeArmazemLacerda(textoBruto) {
    const text = String(textoBruto || '');
    const CNPJ_EMITENTE = '10.018.117/0001-56';
    const emitente = 'ARMAZEM LACERDA LTDA';
    const cnpj_emitente = CNPJ_EMITENTE;
    const reValorBR = /\d{1,3}(?:\.\d{3})*,\d{2}/g;

    const parseBR = (str) => {
        if (!str) return 0;
        return parseFloat(String(str).replace(/\./g, '').replace(',', '.')) || 0;
    };

    // 1. Chave de Acesso — 44 dígitos (grupos de 4, ignorando espaços)
    let chaveAcesso = '';
    const matchChave = text.match(/(?:\d{4}\s*){11}/);
    if (matchChave) {
        chaveAcesso = matchChave[0].replace(/\s+/g, '');
        if (chaveAcesso.length > 44) chaveAcesso = chaveAcesso.substring(0, 44);
        if (chaveAcesso.length !== 44) chaveAcesso = '';
    }

    // 2. Número da NF — prioridade: chave (índices 25..34); fallback: NF-e / Nº impresso
    let numero = 'SN';
    let fonteNf = 'nenhuma';
    if (chaveAcesso.length === 44) {
        const nfChave = chaveAcesso.slice(25, 34).replace(/^0+/, '');
        if (nfChave) {
            numero = nfChave;
            fonteNf = 'chave';
        }
    }
    if (numero === 'SN') {
        const matchNf = text.match(/NF-e\s*([0-9\.]{3,15})/i)
            || text.match(/N[º°]\s*(?:1\s*)?([0-9\.]{3,15})/i);
        if (matchNf) {
            const nfTexto = String(matchNf[1]).replace(/\D/g, '').replace(/^0+/, '');
            if (nfTexto) {
                numero = nfTexto;
                fonteNf = 'texto';
            }
        }
    }

    // 3. Destinatário + CNPJ — ignora cabeçalhos de tabela; aceita pdf-parse (após rótulo)
    //    e pdf2json (razão social aparece ANTES de NOME/RAZÃO SOCIAL).
    let destinatario = 'Não identificado';
    let cnpj_destinatario = '';
    const reBlacklistDest = /C\.?\s*N\.?\s*P\.?\s*J|C\.?\s*P\.?\s*F|CNPJ|CPF|DATA\s*DA\s*EMISS|INSCRI[CÇ][AÃ]O\s*ESTADUAL|ENDERE[CÇ]O|MUNIC[IÍ]PIO|NOME\s*\/?\s*RAZ|DESTINAT|BAIRRO|DISTRITO|\bCEP\b|FONE\s*\/?\s*FAX|HORA\s*DE\s*SA[IÍ]DA|VALOR\s*TOTAL|DUPLICATA|VENCIMENTO/i;
    const reEmpresa = /([A-ZÀ-Ú][A-ZÀ-Ú0-9\s\.\&\-\']{2,80}?(?:LTDA|S\/A|S\.A\.?|ME|EPP|EIRELI))\b/gi;

    const limparCandDest = (raw) => String(raw || '')
        .replace(/\s+/g, ' ')
        .replace(/^[\.\-\s\|]+|[\.\-\s\|]+$/g, '')
        .trim();

    const ehDestinatarioValido = (cand) => {
        const c = limparCandDest(cand);
        if (c.length < 5) return false;
        if (!/[A-Za-zÀ-ú]{3,}/.test(c)) return false;
        if (reBlacklistDest.test(c)) return false;
        if (/ARMAZEM\s+LACERDA/i.test(c)) return false;
        return true;
    };

    // Janela ao redor de DESTINATÁRIO / NOME/RAZÃO (antes e depois — cobre os 2 layouts)
    const idxDest = text.search(/DESTINAT[AÁ]RIO(?:\s*\/\s*REMETENTE)?/i);
    const idxNome = text.search(/NOME\s*\/\s*RAZ[AÃ]O\s*SOCIAL/i);
    const ancora = idxNome >= 0 ? idxNome : idxDest;
    const blocoDest = ancora >= 0
        ? text.slice(Math.max(0, ancora - 400), Math.min(text.length, ancora + 500))
        : text.slice(0, 2000);

    // Linha imediatamente após NOME/RAZÃO SOCIAL (pdf-parse)
    const aposNome = text.match(/NOME\s*\/\s*RAZ[AÃ]O\s*SOCIAL[\s\S]{0,80}?[\r\n]+([^\r\n]+)/i);
    // Linha imediatamente antes de NOME/RAZÃO SOCIAL (pdf2json)
    const antesNome = text.match(/([^\r\n]+)\r?\n[^\r\n]*NOME\s*\/\s*RAZ[AÃ]O\s*SOCIAL/i);

    const candidatos = [];
    if (aposNome) candidatos.push(limparCandDest(aposNome[1]));
    if (antesNome) candidatos.push(limparCandDest(antesNome[1]));
    for (const m of blocoDest.matchAll(reEmpresa)) {
        candidatos.push(limparCandDest(m[1]));
    }

    for (const cand of candidatos) {
        if (ehDestinatarioValido(cand)) {
            destinatario = cand;
            break;
        }
    }

    const cnpjs = [...text.matchAll(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/g)].map(m => m[1]);
    const cnpjNoBloco = [...blocoDest.matchAll(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/g)].map(m => m[1]);
    const cnpjCand = [...cnpjNoBloco, ...cnpjs].find(c => c !== CNPJ_EMITENTE);
    if (cnpjCand) cnpj_destinatario = cnpjCand;

    // 4. Valor Total da Nota — NUNCA usar VALOR TOTAL DOS PRODUTOS.
    //    pdf-parse: valores DEPOIS do rótulo (TRANSPORTADOR vem depois).
    //    pdf2json: valores ANTES do rótulo (TRANSPORTADOR vem antes — ordem invertida).
    let valor = '0,00';
    let valoresEncontradosDebug = [];
    const labelNota = text.match(/VALOR\s+TOTAL\s+DA\s+NOTA/i);

    if (labelNota && labelNota.index != null) {
        const idx = labelNota.index;
        const labelLen = labelNota[0].length;

        // Passo A — janela DEPOIS do rótulo (até TRANSPORTADOR ou 250 chars)
        const afterSlice = text.slice(idx + labelLen);
        const cutTransp = afterSlice.search(/TRANSPORTADOR/i);
        const layoutPdfParse = cutTransp >= 0; // TRANSPORTADOR após o rótulo ⇒ ordem normal
        const blocoDepois = layoutPdfParse
            ? afterSlice.slice(0, Math.min(cutTransp, 500))
            : afterSlice.slice(0, 250);
        const valsDepois = [...blocoDepois.matchAll(reValorBR)].map(m => m[0]);
        const posDepois = valsDepois.filter(v => parseBR(v) > 0);

        // Passo A (pdf2json) — linha de valores imediatamente acima do rótulo
        // (não usar janela ampla: a fatura/ano colado geraria falso "765.850,00")
        let posAntes = [];
        if (!layoutPdfParse) {
            const linhasAntes = text.slice(0, idx).split(/\r?\n/);
            for (let i = linhasAntes.length - 1; i >= 0 && i >= linhasAntes.length - 6; i--) {
                const nums = [...linhasAntes[i].matchAll(reValorBR)]
                    .map(m => m[0])
                    .filter(v => parseBR(v) > 0);
                if (nums.length) {
                    posAntes = nums;
                    break;
                }
            }
        }

        valoresEncontradosDebug = [
            ...posAntes.map(v => `antes:${v}`),
            ...posDepois.map(v => `depois:${v}`)
        ];

        if (layoutPdfParse && posDepois.length) {
            // Último > 0 do bloco = VALOR TOTAL DA NOTA (ICMS ST / produtos vêm antes)
            valor = posDepois[posDepois.length - 1];
        } else if (posAntes.length) {
            valor = posAntes[posAntes.length - 1];
        } else if (posDepois.length) {
            valor = posDepois[posDepois.length - 1];
        }
    }

    // Passo B — FATURA/DUPLICATA (só se Passo A ainda for 0); cobre ordem normal e invertida
    if (valor === '0,00' || parseBR(valor) === 0) {
        const idxFat = text.search(/FATURA\s*\/?\s*DUPLICATA/i);
        if (idxFat >= 0) {
            const trechoFat = text.slice(Math.max(0, idxFat - 350), Math.min(text.length, idxFat + 350));
            // Prefere padrão nº + vencimento + valor (colado ou espaçado)
            const matchFat = trechoFat.match(/(\d{3})\s*(\d{2}\/\d{2}\/\d{4})\s*(\d{1,3}(?:\.\d{3})*,\d{2})/)
                || trechoFat.match(/(\d{2}\/\d{2}\/\d{4})\s+(\d{1,3}(?:\.\d{3})*,\d{2})/);
            if (matchFat) {
                const valorFatura = matchFat[matchFat.length - 1];
                if (parseBR(valorFatura) > 0) valor = valorFatura;
            } else {
                const idxCalc = trechoFat.search(/C[AÁ]LCULO\s+DO\s+IMPOSTO/i);
                const sub = idxCalc >= 0 ? trechoFat.slice(0, idxCalc) : trechoFat;
                const posFat = [...sub.matchAll(reValorBR)].map(m => m[0]).filter(v => parseBR(v) > 0);
                if (posFat.length) valor = posFat[posFat.length - 1];
            }
        }
    }

    const valorFormatado = valor;
    const valorDecimal = parseBR(valor).toFixed(2);

    // 5. Data de Emissão
    let dataEmissao = '';
    const matchData = text.match(/DATA\s*DA\s*EMISS[AÃ]O[\s\S]{0,300}?(\d{2}\/\d{2}\/\d{4})/i)
        || text.match(/(\d{2}\/\d{2}\/\d{4})\s+\d{2}:\d{2}:\d{2}/);
    if (matchData) dataEmissao = matchData[1];

    console.log(`[DANFE Armazém Lacerda] Valores encontrados após VALOR TOTAL DA NOTA: ${valoresEncontradosDebug.join(', ') || '(nenhum)'} | Selecionado: ${valorFormatado} | Destinatário: ${destinatario}`);
    console.log(`[DANFE Armazém Lacerda] NF: ${numero} | Destinatário: ${destinatario} | Valor Total: ${valorFormatado}`);

    return {
        numero,
        valor: valorFormatado,
        valorDecimal,
        emitente,
        cnpj_emitente,
        destinatario,
        cnpj_destinatario,
        chaveAcesso,
        dataEmissao,
        fonteNf
    };
}

// --- EXTRAÇÃO DE NOTA FISCAL (DANFE) - VERSÃO V6 (CHAVE + VALOR ROBUSTO) ---
function parseValorBR(str) {
    if (!str) return 0;
    return parseFloat(String(str).replace(/\./g, '').replace(',', '.')) || 0;
}

function primeiroValorMonetarioPositivo(trecho) {
    if (!trecho) return null;
    const matches = [...String(trecho).matchAll(/(\d{1,3}(?:\.\d{3})*,\d{2})/g)].map(m => m[1]);
    return matches.find(v => parseValorBR(v) > 0) || null;
}

/** Busca o 1º valor monetário > 0 em até `janela` chars após o rótulo (pula 0,00 intermediários). */
function valorAposRotulo(text, rotuloRegex, janela = 120) {
    const m = text.match(rotuloRegex);
    if (!m || m.index == null) return null;
    const trecho = text.slice(m.index, m.index + m[0].length + janela);
    const positivo = primeiroValorMonetarioPositivo(trecho);
    if (positivo) return { valor: positivo, trecho };
    // Fallback literal da regex do usuário (pode ser 0,00)
    const literal = trecho.match(/(\d{1,3}(?:\.\d{3})*,\d{2})/);
    if (literal) return { valor: literal[1], trecho };
    return null;
}

function extrairChaveAcesso44(text) {
    // Grupos de 4 dígitos (layout típico da chave impressa na DANFE)
    const spaced = text.match(/(?:\d{4}\s*){11}/);
    if (spaced) {
        const digits = spaced[0].replace(/\s+/g, '');
        if (digits.length >= 44) return digits.substring(0, 44);
    }
    // Sequência contínua / com espaços irregulares
    const loose = text.match(/\d(?:[\d\s]{42,60})\d/);
    if (loose) {
        const digits = loose[0].replace(/\s+/g, '');
        if (digits.length >= 44) return digits.substring(0, 44);
    }
    return '';
}

function normalizarNumeroNF(raw) {
    if (raw == null) return '';
    const limpo = String(raw).replace(/\D/g, '').replace(/^0+/, '');
    if (!limpo || limpo === '0') return '';
    return limpo;
}

function extrairDadosNF(text, nomeArquivo = '') {
    console.log("=== TEXTO BRUTO DO PDF (DANFE) ===");
    console.log(text);
    console.log("==================================");

    // ── ROTEAMENTO SEGURO: emitentes com extrator isolado ───────────────────────
    // Qualquer emitente listado aqui é desviado para sua função dedicada.
    // Nenhuma lógica existente (DESTAK, MF, SOBERANA, etc.) é tocada.
    if (ehDanfeArmazemLacerda(text)) {
        return extrairDanfeArmazemLacerda(text);
    }
    if (text.includes('54.502.793/0001-76') || text.toUpperCase().includes('L A DE ASSIS')) {
        return extrairDanfeAssisSacolas(text);
    }
    // ────────────────────────────────────────────────────────────────────────────

    const lines = text.split(/\r\n|\n|\r/);
    let numero = 'SN';
    let fonteNf = 'nenhuma';
    let valor = '0,00';
    let emitente = 'Desconhecido';
    let destinatario = 'Não identificado';

    // 1. Número da NF — cascata (chave → cabeçalho/canhoto → nome do arquivo)
    // a) Via Chave de Acesso (44 dígitos) — índices 25..34 no padrão SEFAZ
    const chaveAcesso = extrairChaveAcesso44(text);
    if (chaveAcesso.length === 44) {
        const nfChave = normalizarNumeroNF(chaveAcesso.substring(25, 34));
        if (nfChave) {
            numero = nfChave;
            fonteNf = 'chave';
        }
    }

    // b) Via Cabeçalho / Canhoto (aceita quebras de linha)
    if (numero === 'SN' || numero === '0') {
        const matchCab = text.match(/(?:NF-?e|DANFE|N[º°o\.]\.?)\s*0*([0-9\.]{1,12})/i);
        if (matchCab) {
            const nfTexto = normalizarNumeroNF(matchCab[1]);
            if (nfTexto) {
                numero = nfTexto;
                fonteNf = 'texto';
            }
        }
    }

    // c) Via Nome do Arquivo (último recurso)
    if ((numero === 'SN' || numero === '0') && nomeArquivo) {
        const matchArq = String(nomeArquivo).match(/NF[_.\-\s]?0*(\d{1,12})/i);
        if (matchArq) {
            const nfArq = normalizarNumeroNF(matchArq[1]);
            if (nfArq) {
                numero = nfArq;
                fonteNf = 'arquivo';
            }
        }
    }

    // Nunca persistir "0" se ainda for lixo residual
    if (numero === '0') numero = 'SN';

    // 2. Valor Total (O Caçador de DANFEs) — prioriza rótulo oficial, depois layouts legados
    valor = '0,00';
    let linhaValorTotal = '';

    // Tática C aprimorada (Comercial Paty e similares): rótulo e valor em linhas distintas.
    // Equivale a VALOR TOTAL DA NOTA[\s\S]{0,120}?(valor), mas ignora 0,00 intermediários (FRETE etc.).
    const hitValorNota = valorAposRotulo(text, /VALOR\s+TOTAL\s+DA\s+NOTA/i, 120);
    if (hitValorNota && parseValorBR(hitValorNota.valor) > 0) {
        valor = hitValorNota.valor;
        linhaValorTotal = hitValorNota.trecho;
    }

    // Tática A: valor espremido antes de TRANSPORTADOR (Padrão REIS COMERCIO)
    if (parseValorBR(valor) <= 0) {
        const matchTransportador = text.match(/(\d{1,3}(?:\.\d{3})*,\d{2})[\s\r\n]*(?:0,00[\s\r\n]*)*TRANSPORTADOR/i);
        if (matchTransportador && parseValorBR(matchTransportador[1]) > 0) {
            valor = matchTransportador[1];
            linhaValorTotal = matchTransportador[0];
        }
    }

    // Tática B: PARCELAS + R$
    if (parseValorBR(valor) <= 0) {
        const matchParcelas = text.match(/PARCELAS[\s\S]{1,50}?(?:R\$|R\s\$)\s*(\d{1,3}(?:\.\d{3})*,\d{2})/i);
        if (matchParcelas && parseValorBR(matchParcelas[1]) > 0) {
            valor = matchParcelas[1];
            linhaValorTotal = matchParcelas[0];
        }
    }

    // Fallback 1: quadro FATURA / DUPLICATA — VALOR ORIGINAL ou VALOR LÍQUIDO
    if (parseValorBR(valor) <= 0) {
        const hitFatura = valorAposRotulo(text, /VALOR\s+(?:ORIGINAL|L[ÍI]QUIDO)/i, 80);
        if (hitFatura && parseValorBR(hitFatura.valor) > 0) {
            valor = hitFatura.valor;
            linhaValorTotal = hitFatura.trecho;
        }
    }

    // Fallback 2: VALOR TOTAL DOS PRODUTOS
    if (parseValorBR(valor) <= 0) {
        const hitProdutos = valorAposRotulo(text, /VALOR\s+TOTAL\s+DOS\s+PRODUTOS/i, 120);
        if (hitProdutos && parseValorBR(hitProdutos.valor) > 0) {
            valor = hitProdutos.valor;
            linhaValorTotal = hitProdutos.trecho;
        }
    }

    // Limpa zeros à esquerda em linhas coladas (ex.: 0,000,000,001.600,00)
    // Só reaplica se ainda não há valor > 0, ou se o trecho é claramente "valores colados".
    if (linhaValorTotal) {
        const linhaColada = /(?:0,00){3,}/.test(linhaValorTotal.replace(/\s+/g, ''));
        const regexValorLimpo = /(?:^|[^0-9])([1-9]\d{0,2}(?:\.\d{3})*,\d{2})/g;
        let matchValorLimpo;
        let ultimoValorValido;
        while ((matchValorLimpo = regexValorLimpo.exec(linhaValorTotal)) !== null) {
            ultimoValorValido = matchValorLimpo[1];
        }
        if (ultimoValorValido && (parseValorBR(valor) <= 0 || linhaColada)) {
            valor = ultimoValorValido;
        }
        const matchValorFinal = linhaValorTotal.match(/(\d{1,3}(?:\.\d{3})*,\d{2})$/);
        if (matchValorFinal && parseValorBR(matchValorFinal[1]) > 0 && (parseValorBR(valor) <= 0 || linhaColada)) {
            valor = matchValorFinal[1];
        }
    }

    // 3. Emitente
    // ⛔️ BLACKLIST: termos estruturais da DANFE que jamais devem ser atribuídos como emitente
    const BLACKLIST_EMITENTE = [
        'DESTINATÁRIO/REMETENTE', 'DESTINATARIO/REMETENTE',
        'DANFE', 'DOCUMENTO AUXILIAR', 'ENTRADA', 'SAÍDA', 'SAIDA'
    ];
    for (let i = 0; i < 20; i++) {
        let l = lines[i] ? lines[i].trim() : '';
        if (l.length > 5 && !l.match(/^\d{2}\//)) {
            const lUpper = l.toUpperCase();
            // Rejeita qualquer termo da blacklist
            if (BLACKLIST_EMITENTE.some(term => lUpper.includes(term.toUpperCase()))) continue;
            if (l.toUpperCase().includes('RECEBEMOS DE')) {
                l = l.replace(/RECEBEMOS DE/i, '').trim();
            }
            l = l.split(/OS PRODUTOS|OS SERVIÇOS|CONSTANTES|CNPJ|\(/i)[0].trim();
            if (l.length > 3) {
                emitente = l;
                break;
            }
        }
    }
    if (emitente.length > 30) emitente = emitente.substring(0, 30).trim();

    // 🔎 Normalização por CNPJ/termo conhecido — SOBERANA INDUSTRIA E COMERCIO LTDA
    if (text.includes('60.338.587/0001-75') || text.toUpperCase().includes('SOBERANA')) {
        emitente = 'SOBERANA INDUSTRIA E COMERCIO LTDA';
    }

    // 4. Destinatário
    // ⛔️ LISTA PROIBIDA para candidatos de destinatário
    const LIXO_DESTINATARIO = [
        'NOME', 'RAZÃO', 'RAZAO', 'SOCIAL', 'ENDEREÇO', 'ENDERECO',
        'INSCRIÇÃO', 'INSCRICAO', 'SUBST', 'CNPJ', 'CPF', 'FONE',
        'DATA', 'SAÍDA', 'SAIDA', 'ENTRADA', 'HORA', 'BAIRRO', 'CEP',
        'MUNICÍPIO', 'MUNICIPIO', 'FATURA', 'DUPLICATA', 'VENCIMENTO',
        'DESTINATÁRIO', 'DESTINATARIO', 'REMETENTE', 'NOME/RAZÃO', 'NOME / RAZAO'
    ];

    const ehCandidatoValido = (cand) => {
        if (!cand || cand.length < 3) return false;
        if (/^[\.\-\s\|_\/\\]+$/.test(cand)) return false; // só pontuação
        const cu = cand.toUpperCase();
        if (LIXO_DESTINATARIO.some(t => cu.includes(t))) return false;
        if (!/[A-Za-zÀ-ú]{3,}/.test(cand)) return false; // precisa ter letras reais
        return true;
    };

    // Estratégia 1: Extrai seção DESTINATÁRIO/REMETENTE e busca campo NOME/RAZÃO SOCIAL
    const secaoDestMatch = text.match(
        /DESTINAT[AÁ]RIO\s*\/\s*REMETENTE([\s\S]{1,1000}?)(?:C[AÁ]LCULO\s*DO\s*IMPOSTO|TRANSPORTADOR|DADOS\s*DO\s*PRODUTO)/i
    );
    if (secaoDestMatch) {
        const secao = secaoDestMatch[1];
        // Procura rótulo "NOME/RAZÃO SOCIAL" (ou variações) e pega a linha logo abaixo
        const matchNomeRazao = secao.match(
            /NOME\s*[\/|]\s*RAZ[ÃA]O\s*SOCIAL[\r\n]+([^\r\n]+)/i
        );
        if (matchNomeRazao) {
            let candidato = matchNomeRazao[1].trim()
                .replace(/^[\.\-\s\|]+|[\.\-\s\|]+$/g, '')
                .replace(/\s{2,}/g, ' ');
            const matchCNPJ = candidato.match(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
            if (matchCNPJ) candidato = candidato.split(matchCNPJ[0])[0].trim();
            if (ehCandidatoValido(candidato)) {
                destinatario = candidato;
            }
        }

        // Se não achou via NOME/RAZÃO SOCIAL, varre as linhas da seção
        if (destinatario === 'Não identificado') {
            for (const linha of secao.split(/\r\n|\n|\r/)) {
                let candidato = linha.trim()
                    .replace(/^[\.\-\s\|]+|[\.\-\s\|]+$/g, '')
                    .replace(/\s{2,}/g, ' ');
                const matchCNPJ = candidato.match(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
                if (matchCNPJ) candidato = candidato.split(matchCNPJ[0])[0].trim();
                if (ehCandidatoValido(candidato)) {
                    destinatario = candidato;
                    break;
                }
            }
        }
    }

    // Estratégia 2: Scanner de linhas (fallback para layouts sem seção delimitada)
    if (destinatario === 'Não identificado') {
        for (let i = 0; i < lines.length; i++) {
            const linhaAtual = lines[i].toUpperCase();

            if (linhaAtual.includes('DESTINATARIO') || linhaAtual.includes('DESTINATÁRIO')) {
                // Varre as próximas 14 linhas em busca do primeiro candidato válido
                for (let j = 1; j <= 14; j++) {
                    if (i + j >= lines.length) break;
                    let candidato = lines[i + j].trim()
                        .replace(/^[\.\-\s\|]+|[\.\-\s\|]+$/g, '')
                        .replace(/\s{2,}/g, ' ');
                    const matchCNPJ = candidato.match(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
                    if (matchCNPJ) candidato = candidato.split(matchCNPJ[0])[0].trim();
                    if (ehCandidatoValido(candidato)) {
                        destinatario = candidato;
                        break;
                    }
                }
                break;
            }
        }
    }

    // 🏷️ INTERCEPTADOR PARA DESTAK EMBALAGENS
    // O layout da Destak esmaga colunas, por isso aplicamos extração cirúrgica aqui.
    if (text.toUpperCase().includes('DESTAK')) {

        // Destinatário: nome vem na linha logo a seguir a "FATURA", colado ao CNPJ
        // Ex: "FATURA\nBONTEMPO SUPERMERCADO LTDA00.889.627/0001-45"
        const matchDestDestak = text.match(/FATURA[\r\n]+([A-Z][A-Z\s\.\-\&]+?)(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
        if (matchDestDestak) {
            destinatario = matchDestDestak[1].trim();
        }

        // Valor: a Linha 2 dos totais tem SEMPRE 5 campos zerados colados (Frete, Seguro,
        // Desconto, Outras, IPI) seguidos do Valor Total. Ex:
        //   Linha 1 (impostos): 2.500,00562,500,000,002.500,00  ← só 2 zeros, regex não dá match
        //   Linha 2 (totais):   0,000,000,000,000,002.500,00    ← exatamente 5 zeros, dá match
        // Usar {5} garante que não confundimos com a Linha 1 (máx. 2 zeros seguidos).
        const matchValorDestak = text.match(/(?:0,00){5}([1-9]\d{0,2}(?:\.\d{3})*,\d{2})/);
        if (matchValorDestak) {
            valor = matchValorDestak[1];
        }
    }

    // Limpeza final do destinatário: remove rótulos estruturais residuais e pontuação solta
    destinatario = destinatario
        .replace(/NOME\s*[\/|]\s*RAZ[ÃA]O\s*SOCIAL/gi, '')
        .replace(/CNPJ\s*[\/|]\s*CPF/gi, '')
        .replace(/^[\.\-\s\|]+|[\.\-\s\|]+$/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

    // Segurança: se após a limpeza restar só pontuação ou string muito curta, reseta
    if (/^[\.\-\s\|_\/\\]+$/.test(destinatario) || destinatario.length < 3) {
        destinatario = 'Não identificado';
    }

    // 🔎 Normalização por CNPJ/termo conhecido — AMARELAO COMERCIO VAREJISTA DE ALIMENTOS LTDA
    if (text.includes('35.795.631/0001-29') || text.toUpperCase().includes('AMARELAO')) {
        destinatario = 'AMARELAO COMERCIO VAREJISTA DE ALIMENTOS LTDA';
    }

    // Decimal limpo (ex.: 1800.00) — WhatsApp usa `valor` no padrão BR (1.800,00)
    const valorDecimal = parseValorBR(valor).toFixed(2);

    console.log(`[DANFE Parser] Emitente: ${emitente} | NF: ${numero} | Valor: ${valor} | Fonte NF: ${fonteNf}`);

    return { numero, valor, valorDecimal, emitente, destinatario, fonteNf };
}

// ============================================================
// 🏦  EXTRATOR ISOLADO — BOLETO ARMAZEM LACERDA / COREL (Bradesco)
// ============================================================
function extrairBoletoArmazemLacerda(textoBruto, nomeArquivo = '') {
    const text = String(textoBruto || '');
    const textoLimpo = text.replace(/\s+/g, ' ').trim();
    const textoOcrNorm = normalizarOcrDigitos(text);
    const textoSemEspacos = textoSemEspacosUpper(textoOcrNorm);
    const beneficiario = 'ARMAZEM LACERDA LTDA';
    const cnpj_beneficiario = '10.018.117/0001-56';

    const formatarValorBR = (num) => {
        const n = Number(num);
        if (!Number.isFinite(n)) return '0,00';
        return n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    const normalizarCnpj14 = (raw) => {
        const digitos = normalizarOcrDigitos(String(raw || '')).replace(/\D/g, '');
        // Remove zero à esquerda extra (15 dígitos → 14)
        const cnpj = digitos.length === 15 && digitos.startsWith('0')
            ? digitos.slice(1)
            : digitos.slice(-14);
        if (cnpj.length !== 14) return '';
        return `${cnpj.slice(0, 2)}.${cnpj.slice(2, 5)}.${cnpj.slice(5, 8)}/${cnpj.slice(8, 12)}-${cnpj.slice(12)}`;
    };

    // 1. Número da NF — instruções TITULO REF. NF …; fallback Nº do documento / compacto / nome do arquivo
    let nf = 'SN';
    const matchNfInst = text.match(/TITULO\s+REF\.?\s*NF\s*0*([0-9OIl]{1,9})/i)
        || textoLimpo.match(/TITULO\s+REF\.?\s*NF\s*0*([0-9OIl]{1,9})/i)
        || textoSemEspacos.match(/TITULOREF\.?NF0*([0-9]{1,9})/i);
    if (matchNfInst) {
        nf = normalizarOcrDigitos(matchNfInst[1]).replace(/\D/g, '').replace(/^0+/, '') || 'SN';
    } else {
        const matchNfDoc = text.match(/N[º°]\s*do\s*documento[\s\S]{0,60}?0*([0-9OIl]{1,9})(?:\/\d+)?/i)
            || textoSemEspacos.match(/N[º°]?DODOCUMENTO0*([0-9]{1,9})/i);
        if (matchNfDoc) {
            nf = normalizarOcrDigitos(matchNfDoc[1]).replace(/\D/g, '').replace(/^0+/, '') || 'SN';
        }
    }
    if ((nf === 'SN' || !nf) && nomeArquivo) {
        const matchArq = String(nomeArquivo).match(/NF\s*0*([0-9]{3,9})/i);
        if (matchArq) nf = matchArq[1].replace(/^0+/, '');
    }

    // 2. Valor do Documento — linha digitável (últimos 10 dígitos / 100); ignora juros/multa
    let valor = '0,00';
    let valorDecimal = '0.00';
    // Aceita linha com pontos/espaços ou totalmente compactada (só dígitos); OCR 0↔O
    const digitsOnly = normalizarOcrDigitos(text).replace(/\D/g, '');
    const matchLinha = textoOcrNorm.match(/2379\d[\d\.\s]{40,55}/)
        || textoLimpo.match(/2379\d[\d.\s]{40,55}/)
        || textoSemEspacos.match(/2379[\d.]{40,}/)
        || digitsOnly.match(/2379\d{40,}/);
    if (matchLinha) {
        const digits = matchLinha[0].replace(/\D/g, '');
        // Sanidade: preferir exatamente 47 dígitos FEBRABAN
        const linha47 = digits.length >= 47 ? digits.slice(0, 47) : digits;
        if (linha47.length >= 10) {
            const centavos = parseInt(linha47.slice(-10), 10);
            if (Number.isFinite(centavos)) {
                valorDecimal = (centavos / 100).toFixed(2);
                valor = formatarValorBR(centavos / 100);
            }
        }
    }
    if (valor === '0,00') {
        // Campo textual (=) Valor do documento — evita blocos de JUROS/MULTA
        const trechos = [...text.matchAll(
            /\( ?= ?\)\s*Valor\s*do\s*documento([\s\S]{0,80})/gi
        )];
        for (const t of trechos) {
            const bloco = t[1] || '';
            if (/JUROS|MULTA/i.test(bloco)) continue;
            const mVal = bloco.match(/(\d{1,3}(?:\.\d{3})*,\d{2})/);
            if (mVal) {
                valor = mVal[1];
                valorDecimal = parseFloat(valor.replace(/\./g, '').replace(',', '.')).toFixed(2);
                break;
            }
        }
        if (valor === '0,00') {
            const mVal2 = text.match(
                /\( ?= ?\)\s*Valor\s*do\s*documento[\s\S]{0,50}?(\d{1,3}(?:\.\d{3})*,\d{2})/i
            ) || textoLimpo.match(
                /Valor\s*do\s*documento[\s\S]{0,40}?(\d{1,3}(?:\.\d{3})*,\d{2})/i
            );
            if (mVal2 && !/JUROS|MULTA/i.test(text.slice(mVal2.index || 0, (mVal2.index || 0) + 80))) {
                valor = mVal2[1];
                valorDecimal = parseFloat(valor.replace(/\./g, '').replace(',', '.')).toFixed(2);
            }
        }
    }

    // 3. Vencimento — DD/MM/AAAA após "Vencimento" (ignora 07.01.2027 da multa)
    let vencimento = 'Indefinido';
    const matchVenc = text.match(
        /Vencimento(?![\s\S]{0,40}MULTA)[\s\S]{0,80}?(\d{2}\/\d{2}\/\d{4})/i
    ) || text.match(/Vencimento[\s\S]{0,60}?(\d{2}\/\d{2}\/\d{4})/i);
    if (matchVenc) vencimento = matchVenc[1];

    // 4. Pagador + CNPJ (normaliza zero à esquerda 009… → 09…)
    let pagador = 'Não identificado';
    let cnpj_pagador = '';
    const idxPagador = text.search(/Pagador\s*:/i);
    const trechoPag = idxPagador >= 0
        ? text.slice(idxPagador, idxPagador + 400)
        : text;

    const aposPag = trechoPag.match(/Pagador\s*:?\s*([^\r\n]+)/i);
    if (aposPag) {
        const nomeLinha = aposPag[1]
            .split(/CNPJ|CPF|\|/i)[0]
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/[.|]+$/g, '')
            .trim();
        if (nomeLinha.length >= 3 && !/COREL|ARMAZEM\s+LACERDA/i.test(nomeLinha)) {
            pagador = nomeLinha;
        }
    }
    if (pagador === 'Não identificado') {
        const matchPagNome = trechoPag.match(
            /([A-ZÀ-Ú][A-ZÀ-Ú0-9\s\.\&\-\']{2,80}?(?:LTDA|S\/A|S\.A\.?|ME|EPP|EIRELI)\.?)/i
        );
        if (matchPagNome && !/COREL|ARMAZEM\s+LACERDA/i.test(matchPagNome[1])) {
            pagador = matchPagNome[1].replace(/\.\s*$/, '').replace(/\s+/g, ' ').trim();
        }
    }
    const matchCnpjPag = trechoPag.match(
        /(?:CNPJ\s*\/?\s*CPF|CPF\s*\/?\s*CNPJ)\s*:?\s*([0-9\.\-\/]{14,22})/i
    ) || trechoPag.match(/(0*\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
    if (matchCnpjPag) {
        cnpj_pagador = normalizarCnpj14(matchCnpjPag[1]);
    }

    console.log(`[Boleto Armazém Lacerda] NF: ${nf} | Pagador: ${pagador} | Vencimento: ${vencimento} | Valor: ${valor}`);

    return {
        pagador,
        beneficiario,
        cnpj_beneficiario,
        cnpj_pagador,
        vencimento,
        valor,
        valorDecimal,
        nf
    };
}

async function extrairDadosBoleto(text, nomeArquivo = '') {
    console.log("=== TEXTO BRUTO DO PDF (BOLETO) ===");
    console.log(text);
    console.log("===================================");

    // ── ROTEAMENTO SEGURO: boleto Armazém Lacerda / COREL (isolado) ──────────
    if (ehBoletoArmazemLacerda(text)) {
        return extrairBoletoArmazemLacerda(text, nomeArquivo);
    }
    // ─────────────────────────────────────────────────────────────────────────

    // 🛡️ 1. INTERCEPTADOR EXCLUSIVO PARA "COMERCIAL PATY"
    if (text.toUpperCase().includes('COMERCIAL PATY')) {
        let valorFinal = "0,00";
        const matchMulta = text.match(/multa de R\$\s*(\d+,\d{2})/i);
        if (matchMulta) {
            const multa = parseFloat(matchMulta[1].replace(',', '.'));
            valorFinal = (multa * 50).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        }

        // 2. Busca Cirúrgica do Pagador (Radar de Linhas)
        let pagadorFinal = "Não identificado";
        const linhas = text.split(/\r?\n/);
        
        for (let i = 0; i < linhas.length; i++) {
            let linha = linhas[i].trim();
            let upper = linha.toUpperCase();
            
            // Ignora cabeçalhos que quebram a busca
            if (upper.includes('RECIBO')) continue;

            // CASO A: Nome grudado (ex: "PAGADOR REIS COMERCIO")
            if (upper.startsWith('PAGADOR ') || upper.startsWith('PAGADOR: ')) {
                let nome = linha.replace(/^PAGADOR[:\s]+/i, '').trim();
                nome = nome.split(/(?:RUA |AV |AVENIDA |CEP:|CPF|CNPJ|SACADOR|AUTENTICA)/i)[0].trim();
                
                if (nome.length > 3 && /[A-Z]{3,}/i.test(nome) && !nome.toUpperCase().includes('INSTRUÇÕES')) {
                    pagadorFinal = nome;
                }
            }
            // CASO B: "PAGADOR" sozinho, nome espalhado nas próximas 4 linhas
            else if (upper === 'PAGADOR' || upper === 'PAGADOR:' || upper === 'SACADO') {
                for (let j = 1; j <= 4; j++) {
                    if (i + j >= linhas.length) break;
                    let cand = linhas[i + j].trim();
                    let candUpper = cand.toUpperCase();
                    
                    // Pula linhas minúsculas, códigos de barras ou lixo do banco
                    if (cand.length < 3) continue;
                    if (cand.match(/\d{7,}/)) continue;
                    if (candUpper.match(/SACADOR|AVALISTA|CPF|CNPJ|ENDEREÇO|VENCIMENTO|AGENCIA|CÓDIGO|AUTENTICAÇÃO|RECIBO|INSTRUÇÕES|NOSSO/)) continue;
                    
                    // O primeiro texto válido que sobrevive aos filtros é o nome!
                    if (/[A-Z]{3,}/i.test(cand)) {
                        let nome = cand.split(/(?:RUA |AV |AVENIDA |CEP:|CPF|CNPJ)/i)[0].trim();
                        
                        // Ignora se apanhou o Beneficiário por engano na parte de cima do boleto
                        if (!nome.toUpperCase().includes('COMERCIAL PATY')) {
                            pagadorFinal = nome;
                        }
                        break; // Achou o nome, para o radar (mas o loop do documento continua até o rodapé)
                    }
                }
            }
        }

        let vencimentoFinal = "Indefinido";
        const matchVenc = text.match(/Vencimento[\s\S]{1,50}?(\d{2}\/\d{2}\/\d{4})/i);
        if (matchVenc) vencimentoFinal = matchVenc[1];

        let nfFinal = "SN";
        const matchNF = text.match(/NF:\s*(\d+)/i);
        if (matchNF) nfFinal = matchNF[1];

        return {
            pagador: pagadorFinal,
            beneficiario: "COMERCIAL PATY IMPORTACAO LTDA",
            vencimento: vencimentoFinal,
            valor: valorFinal,
            nf: nfFinal
        };
    }

    // ⚙️ 2. EXTRATOR GERAL (Para DESTAK e outros fornecedores)
    const linhas = text.split(/\r?\n/);
    
    let vencimento = "Indefinido";
    const regexData = /(\d{2}\/\d{2}\/\d{4})/;
    for (let i = 0; i < linhas.length; i++) {
        if (linhas[i].match(/Vencimento/i) && i + 1 < linhas.length) {
            const match = linhas[i + 1].match(regexData);
            if (match) { vencimento = match[1]; break; }
        }
    }
    if (vencimento === "Indefinido") {
        const datas = text.match(/(\d{2}\/\d{2}\/\d{4})/g);
        if (datas) vencimento = datas[datas.length - 1];
    }

    let nf = "SN";
    const matchNf = text.match(/NF[:\s\.\-]*(\d+)/i);
    if (matchNf) nf = matchNf[1];

    let pagador = "Não identificado";
    // Prefixos reconhecidos para o campo do pagador em diferentes layouts de boleto
    const prefixosPagador = [
        /^Pagador\s*[:/]\s*/i,
        /^Pagador\s*\/\s*Avalista\s*[:/]?\s*/i,
        /^Nome\s+do\s+Pagador\s*[:/]?\s*/i,
        /^Sacado\s*[:/]?\s*/i,
        /^Sacador\s*\/?\s*Avalista\s*[:/]?\s*/i,
    ];
    for (let i = 0; i < linhas.length; i++) {
        let linha = linhas[i].trim();
        let achou = false;
        let conteudo = '';

        for (const prefixo of prefixosPagador) {
            if (linha.match(prefixo)) {
                conteudo = linha.replace(prefixo, '').split(/CNPJ|CPF/i)[0].trim();
                // Se o campo veio vazio na mesma linha, o nome está na linha seguinte
                if (conteudo.length < 3 && i + 1 < linhas.length) {
                    conteudo = linhas[i + 1].trim().split(/CNPJ|CPF/i)[0].trim();
                }
                achou = true;
                break;
            }
        }

        if (achou && conteudo.length > 3 && !conteudo.includes('(=)') && !/^\d{5,}/.test(conteudo)) {
            pagador = conteudo;
            break;
        }
    }

    let beneficiario = "Não identificado";
    for (let i = 0; i < linhas.length; i++) {
        const linha = linhas[i].trim();
        if (linha.toLowerCase().includes('beneficiário')) {
            if (i + 1 < linhas.length) {
                let candidato = linhas[i + 1].trim();
                if (!candidato.match(/Data|Emissão|Número|Espécie|Aceite/i) && candidato.length > 3) {
                    beneficiario = candidato.split(/CNPJ|CPF/i)[0].trim();
                    break;
                }
            }
        }
    }

    // Pega o maior valor no formato de moeda
    let valor = "0,00";
    const todosValores = text.match(/(\d{1,3}(?:\.\d{3})*,\d{2})/g);
    if (todosValores && todosValores.length > 0) {
        valor = todosValores.reduce((maior, atual) => {
            const parse = (v) => parseFloat(v.replace(/\./g, '').replace(',', '.'));
            return parse(atual) > parse(maior) ? atual : maior;
        });
    }

    return { pagador, beneficiario, vencimento, valor, nf };
}

// ========================================================
// 💾 GESTOR FINANCEIRO — Fase 1
// ========================================================

function lerDadosFinanceiros() {
    try {
        if (fs.existsSync(CAMINHO_DADOS_FINANCEIROS)) {
            const raw = fs.readFileSync(CAMINHO_DADOS_FINANCEIROS, 'utf-8');
            return JSON.parse(raw);
        }
    } catch (err) {
        console.log('⚠️ Erro ao ler dados_financeiros.json, criando novo:', err.message);
    }
    return { boletos: [], notas: [] };
}

function salvarDadosFinanceiros(dados) {
    try {
        fs.writeFileSync(CAMINHO_DADOS_FINANCEIROS, JSON.stringify(dados, null, 2), 'utf-8');
        backupDadosFinanceiros();
    } catch (err) {
        console.error('❌ Erro ao salvar dados_financeiros.json:', err.message);
    }
}

function guardarBoleto({ beneficiario, pagador, valor, vencimento, nf }) {
    const dados = lerDadosFinanceiros();
    const jaExiste = dados.boletos.some(b =>
        b.beneficiario === beneficiario && b.vencimento === vencimento && b.nf === nf
    );
    if (jaExiste) return;

    dados.boletos.push({
        tipo: 'BOLETO',
        beneficiario,
        pagador,
        valor,
        vencimento,
        nf,
        dataProcessamento: new Date().toISOString().split('T')[0],
        pago: false
    });
    salvarDadosFinanceiros(dados);
    console.log('💾 Boleto guardado no Gestor Financeiro.');
}

function guardarNota({ emitente, destinatario, valor, numero }) {
    const dados = lerDadosFinanceiros();
    const jaExiste = dados.notas.some(n => n.numero === numero && n.emitente === emitente);
    if (jaExiste) return;

    dados.notas.push({
        tipo: 'DANFE',
        emitente,
        destinatario,
        valor,
        numero,
        dataProcessamento: new Date().toISOString().split('T')[0]
    });
    salvarDadosFinanceiros(dados);
    console.log('💾 Nota Fiscal guardada no Gestor Financeiro.');
}

// ========================================================
// ☁️ O COFRE — Backup iCloud Drive (Fase 2)
// ========================================================

function copiarParaIcloud(caminhoOrigem, nomeArquivo, tipo) {
    try {
        const pastaDestino = tipo === 'DANFE' ? PASTA_ICLOUD_NOTAS : PASTA_ICLOUD_BOLETOS;
        const caminhoDestino = path.join(pastaDestino, nomeArquivo);
        fs.copyFileSync(caminhoOrigem, caminhoDestino);
        console.log(`☁️ Backup iCloud: ${nomeArquivo}`);
    } catch (err) {
        console.error(`⚠️ Falha no backup iCloud: ${err.message}`);
    }
}

function backupDadosFinanceiros() {
    try {
        if (fs.existsSync(CAMINHO_DADOS_FINANCEIROS)) {
            const destino = path.join(PASTA_ICLOUD, 'dados_financeiros.json');
            fs.copyFileSync(CAMINHO_DADOS_FINANCEIROS, destino);
            console.log('☁️ Backup iCloud: dados_financeiros.json');
        }
    } catch (err) {
        console.error(`⚠️ Falha no backup do JSON: ${err.message}`);
    }
}

function backupCompletoIcloud() {
    let totalCopiado = 0;

    const copiarPasta = (origem, destino) => {
        if (!fs.existsSync(origem)) return 0;
        if (!fs.existsSync(destino)) fs.mkdirSync(destino, { recursive: true });
        let count = 0;
        for (const arquivo of fs.readdirSync(origem)) {
            const caminhoOrig = path.join(origem, arquivo);
            if (fs.statSync(caminhoOrig).isFile() && arquivo.endsWith('.pdf')) {
                const caminhoDest = path.join(destino, arquivo);
                if (!fs.existsSync(caminhoDest)) {
                    fs.copyFileSync(caminhoOrig, caminhoDest);
                    count++;
                }
            }
        }
        return count;
    };

    totalCopiado += copiarPasta(path.join(DATA_DIR, 'boletos'), PASTA_ICLOUD_BOLETOS);
    totalCopiado += copiarPasta(path.join(DATA_DIR, 'notas'), PASTA_ICLOUD_NOTAS);
    backupDadosFinanceiros();

    return totalCopiado;
}

// ========================================================
// ⏰ ROTINAS AUTOMÁTICAS (node-cron)
// ========================================================

// 08:00 — Alerta de boletos a vencer hoje ou amanhã
cron.schedule('0 8 * * *', async () => {
    console.log('⏰ Rotina 08:00: Verificando boletos a vencer...');
    try {
        const dados = lerDadosFinanceiros();
        if (!dados.boletos || dados.boletos.length === 0) return;

        const hoje = new Date();
        hoje.setHours(0, 0, 0, 0);
        const amanha = new Date(hoje);
        amanha.setDate(amanha.getDate() + 1);

        const formatarData = (d) =>
            `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

        const hojeStr = formatarData(hoje);
        const amanhaStr = formatarData(amanha);

        const urgentes = dados.boletos.filter(b =>
            !b.pago && (b.vencimento === hojeStr || b.vencimento === amanhaStr)
        );

        for (const boleto of urgentes) {
            const quando = boleto.vencimento === hojeStr ? 'HOJE' : 'AMANHÃ';
            await enviarTelegram(
                `⚠️ *Atenção!* O boleto de *${boleto.beneficiario}* (NF: ${boleto.nf || 'S/N'}) no valor de R$ ${boleto.valor} vence *${quando}* (${boleto.vencimento})!`
            );
            await delay(1000);
        }

        if (urgentes.length > 0) {
            console.log(`📨 ${urgentes.length} alerta(s) de vencimento enviado(s).`);
        } else {
            console.log('✅ Nenhum boleto a vencer hoje ou amanhã.');
        }
    } catch (err) {
        console.error('❌ Erro na rotina de alertas:', err.message);
    }
}, { timezone: 'America/Sao_Paulo' });

// 18:00 — Relatório diário
cron.schedule('0 18 * * *', async () => {
    console.log('⏰ Rotina 18:00: Gerando relatório diário...');
    try {
        const dados = lerDadosFinanceiros();
        const hojeStr = new Date().toISOString().split('T')[0];

        const boletosHoje = (dados.boletos || []).filter(b => b.dataProcessamento === hojeStr);
        const notasHoje = (dados.notas || []).filter(n => n.dataProcessamento === hojeStr);
        const totalDocs = boletosHoje.length + notasHoje.length;

        if (totalDocs === 0) {
            await enviarTelegram('📊 *Resumo do Dia:* Nenhum documento processado hoje.');
            return;
        }

        const parseValor = (v) => parseFloat((v || '0').replace(/\./g, '').replace(',', '.'));

        const totalBoletos = boletosHoje.reduce((sum, b) => sum + parseValor(b.valor), 0);
        const totalNotas = notasHoje.reduce((sum, n) => sum + parseValor(n.valor), 0);
        const totalMovimentado = totalBoletos + totalNotas;

        const formatarReais = (n) =>
            n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        let msg = `📊 *Resumo do Dia:* Hoje foram processados ${totalDocs} documento(s).\n`;
        msg += `💰 *Total movimentado:* R$ ${formatarReais(totalMovimentado)}\n`;
        if (boletosHoje.length > 0) msg += `  • ${boletosHoje.length} boleto(s): R$ ${formatarReais(totalBoletos)}\n`;
        if (notasHoje.length > 0) msg += `  • ${notasHoje.length} nota(s) fiscal(is): R$ ${formatarReais(totalNotas)}`;

        await enviarTelegram(msg);
        console.log('📨 Relatório diário enviado.');
    } catch (err) {
        console.error('❌ Erro na rotina de relatório:', err.message);
    }
}, { timezone: 'America/Sao_Paulo' });

// 02:00 — Backup completo para iCloud
cron.schedule('0 2 * * *', async () => {
    console.log('⏰ Rotina 02:00: Backup completo para iCloud...');
    try {
        const novos = backupCompletoIcloud();
        const msg = novos > 0
            ? `☁️ *Backup iCloud concluído!* ${novos} novo(s) PDF(s) copiado(s) + dados financeiros sincronizados.`
            : `☁️ *Backup iCloud concluído!* Tudo já estava sincronizado.`;
        await enviarTelegram(msg);
        console.log(`☁️ Backup completo: ${novos} novo(s) arquivo(s).`);
    } catch (err) {
        console.error('❌ Erro no backup iCloud:', err.message);
        await enviarTelegram(`❌ *Falha no backup iCloud:* ${err.message}`);
    }
}, { timezone: 'America/Sao_Paulo' });

console.log('⏰ Rotinas do Gestor Financeiro agendadas (02h backup / 08h alertas / 18h relatório).');

// ========================================================
// 🛑 GRACEFUL SHUTDOWN — Via Telegram
// ========================================================
let shutdownEmAndamento = false;

const desligarComAviso = async (sinal) => {
    if (shutdownEmAndamento) return;
    shutdownEmAndamento = true;

    console.log(`\n🔴 Sinal ${sinal} recebido. Avisando via Telegram...`);
    encerramentoSolicitado = true;
    if (reconexaoAgendada) {
        clearTimeout(reconexaoAgendada);
        reconexaoAgendada = null;
    }

    try {
        await enviarTelegram('🔴 *Menino do Alho:* Servidor desligado pelo Painel de Controlo.');
        console.log('✅ Aviso enviado via Telegram.');
    } catch (err) {
        console.error('⚠️ Falha ao enviar Telegram:', err.message);
    }

    try {
        await fecharSocketAnterior();
        gravarStatusWP('desconectado');
    } catch {}

    process.exit(0);
};

process.removeAllListeners('SIGINT');
process.removeAllListeners('SIGTERM');

process.on('SIGINT', () => desligarComAviso('SIGINT'));
process.on('SIGTERM', () => desligarComAviso('SIGTERM'));

// ========================================================
// 🌐 SERVIDOR HTTP — Render exige que a aplicação ouça
//    na porta indicada por process.env.PORT em 0.0.0.0.
// ========================================================
const PORT = process.env.PORT || 8080;

function tokenControleEsperado() {
    return process.env.API_BOT_TOKEN || process.env.API_TOKEN || API_BOT_TOKEN;
}

function validarApiKey(req) {
    const key = req.headers['x-api-key'];
    const esperado = tokenControleEsperado();
    return Boolean(key && esperado && key === esperado);
}

function lerBodyJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            if (chunks.length === 0) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
            } catch (err) {
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

function limparPastasSessaoBaileys() {
    const pastas = new Set([
        authFolder,
        PASTA_AUTH_BAILEYS,
        path.join(baseDataDir, 'auth_info_baileys'),
        path.join(process.env.DATA_DIR || '/data', 'auth_info_baileys'),
        path.join(__dirname, 'auth_info_baileys')
    ]);
    for (const pasta of pastas) {
        try {
            if (fs.existsSync(pasta)) {
                fs.rmSync(pasta, { recursive: true, force: true });
                console.log(`🧹 Sessão Baileys apagada: ${pasta}`);
            }
        } catch (err) {
            console.warn(`⚠️ Falha ao apagar sessão em ${pasta}:`, err.message);
        }
    }
}

http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const urlPath = (req.url || '/').split('?')[0];

    if (urlPath === '/health' || urlPath === '/') {
        // Lê o status atual do WhatsApp para expor no health check
        let wpStatus = 'desconhecido';
        try {
            if (fs.existsSync(CAMINHO_WP_STATUS)) {
                const raw = fs.readFileSync(CAMINHO_WP_STATUS, 'utf-8');
                wpStatus = JSON.parse(raw).status || 'desconhecido';
            }
        } catch (_) { /* ignora */ }

        res.writeHead(200);
        res.end(JSON.stringify({ status: 'ok', whatsapp: wpStatus, ts: Date.now() }));
        return;
    }

    if (urlPath === '/api/qr') {
        // QR Code para leitura remota (útil na interface do Render)
        try {
            if (fs.existsSync(CAMINHO_QR_ATUAL)) {
                const raw = fs.readFileSync(CAMINHO_QR_ATUAL, 'utf-8');
                const dados = JSON.parse(raw);
                const expirado = (Date.now() - (dados.ts || 0)) > 60000;
                res.writeHead(200);
                res.end(JSON.stringify({ qr: expirado ? null : (dados.qr || ultimoQrCodeDataUrl) }));
            } else {
                res.writeHead(200);
                res.end(JSON.stringify({ qr: ultimoQrCodeDataUrl }));
            }
        } catch (err) {
            res.writeHead(200);
            res.end(JSON.stringify({ qr: ultimoQrCodeDataUrl, erro: err.message }));
        }
        return;
    }

    // ── Rotas protegidas de controlo remoto (painel externo) ──
    if (urlPath === '/api/controle/status' && req.method === 'GET') {
        if (!validarApiKey(req)) {
            res.writeHead(403);
            res.end(JSON.stringify({ erro: 'Forbidden' }));
            return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({
            status: statusConexao,
            qr_code: ultimoQrCodeDataUrl,
            timestamp: new Date().toISOString()
        }));
        return;
    }

    if (urlPath === '/api/controle/resetar' && req.method === 'POST') {
        if (!validarApiKey(req)) {
            res.writeHead(403);
            res.end(JSON.stringify({ erro: 'Forbidden' }));
            return;
        }

        let body = {};
        try {
            body = await lerBodyJson(req);
        } catch (_) {
            body = {};
        }

        const limparSessao = body.limpar_sessao === true;

        statusConexao = 'reiniciando';
        ultimoQrCodeDataUrl = null;
        gravarStatusWP('reiniciando');
        gravarQRAtual(null);

        if (limparSessao) {
            limparPastasSessaoBaileys();
        }

        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, mensagem: 'Reiniciando conexão do robô...' }));

        setTimeout(async () => {
            try {
                if (reconexaoAgendada) {
                    clearTimeout(reconexaoAgendada);
                    reconexaoAgendada = null;
                }
                await fecharSocketAnterior();

                if (limparSessao) {
                    // Railway/Render reinicia o container com a sessão limpa
                    console.log('🔄 Reset com limpeza de sessão — encerrando processo para reinício automático...');
                    process.exit(0);
                }

                console.log('🔄 Reset sem limpeza — reiniciando conexão Baileys...');
                await iniciarBot();
            } catch (err) {
                console.error('❌ Falha no reset remoto:', err?.message || err);
                statusConexao = 'desconectado';
                gravarStatusWP('desconectado');
            }
        }, 500);
        return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ erro: 'Rota não encontrada' }));
}).listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Servidor HTTP ativo em http://0.0.0.0:${PORT} (Render health check OK)`);
    console.log('🔐 Controlo remoto: GET /api/controle/status | POST /api/controle/resetar');
});
