# Conector do Sistema de Lembretes — Render (grátis)

Conector WhatsApp Web **direto, sem Evolution API**, para o Sistema de
Lembretes (multi-cliente). Um cliente = uma sessão de WhatsApp Web,
com QR Code real por cliente, Kanban Solicitado → Em andamento → Feito,
leitura automática das conversas e envio só com aprovação do operador.

Conta do Render do Luiz: criada em 09/12/2026 com Google
(luizfelipe201798@gmail.com), plano free, sem cartão.

## Arquivos

| Arquivo | O que é |
|---|---|
| `server.js` | Servidor Node + Express. Endpoints de status, QR, leitura e envio. |
| `package.json` | Dependências (`express`, `whatsapp-web.js`, `qrcode`) e `npm start`. Node 20+. |
| `Dockerfile` | Imagem leve `node:20-slim` + Chromium do sistema (o puppeteer não baixa outro Chrome). |
| `render.yaml` | Blueprint do Render: web service free, `healthCheckPath: /health`. |
| `.env.example` | Modelo de variáveis. **Nunca** suba o `.env` real. |
| `KEEP-ALIVE.md` | Como manter o serviço acordado (ping a cada 10 min). |
| `keep-alive.sh` | Script opcional de ping (o recomendado é cron-job.org). |
| `data/` | Mensagens lidas por cliente (`cliente-<id>.json`). Começa vazio. |
| `sessions/` | Sessões do WhatsApp Web (disco efêmero no free). |

## Endpoints

Públicos (sem chave, sem dados de clientes):

- `GET /health` — keep-alive e health check do Render. Responde `{ok:true, ...}`.
- `GET /` — status geral do conector e lista de endpoints.

Com chave (`x-connector-key: <CONNECTOR_KEY>`):

- `GET /clients` — clientes cadastrados (começa vazio).
- `POST /clients {id, nome, whatsapp}` — cadastra um cliente (espaço vazio). `whatsapp` é opcional, ex.: `"81997053323"` — é guardado só com dígitos (`5581997053323`, com DDI 55) e usado pelo pareamento por código.
- `GET /status/:cliente` — status da sessão (`desconectado`, `aguardando_qr`, `conectado`).
- `POST /client/:cliente/conectar` — inicia o WhatsApp Web e gera o QR real.
- `GET /qr/:cliente` — QR real (`qr` + `qrImagem` em base64) ou status honesto sem QR falso. O QR expira em ~20 s: peça de novo se vencer.
- `POST /client/:cliente/codigo {numero?}` — **código de pareamento, alternativa ao QR** (para quem só tem o celular e não consegue escanear o QR da própria tela). Usa o número cadastrado no cliente ou o `numero` do corpo. Retorna `{ok:true, codigo:"XXXX-XXXX", instrucao:...}`. Se o WhatsApp ainda não estiver pronto, responde 409 pedindo nova tentativa — nunca inventa código. Se a versão do whatsapp-web.js não tiver `requestPairingCode`, responde 501 claro.
- `POST /client/:cliente/desconectar` — logout da sessão.
- `POST /client/:cliente/autorizar {consentimento:true}` — registra a autorização de leitura (LGPD). Sem isso, a leitura fica pausada.
- `GET /messages/:cliente?limit=50` — últimas mensagens lidas (ignora grupos, não relê a mesma).
- `POST /send {cliente, para, texto, aprovado:true}` — envia **só** com `aprovado:true` e WhatsApp conectado. `para` com DDI+DDD, só dígitos (ex.: `5581999999999`).

Sem `CONNECTOR_KEY` configurada, os endpoints com chave respondem 503.
Sem `whatsapp-web.js` disponível, QR/envio respondem com status
`whatsapp_indisponivel` — nunca com QR falso.

## Deploy passo a passo no Render

### 1. Subir o código no GitHub

1. No GitHub, criar um repositório novo (ex.: `conector-sistema-lembretes`). Pode ser privado.
2. Subir **esta pasta** (`conector-render/`) como raiz do repositório:
   - `server.js`, `package.json`, `Dockerfile`, `render.yaml`, `.env.example`,
     `KEEP-ALIVE.md`, `README.md`, `keep-alive.sh`, `.gitignore`.
   - **Não** subir `node_modules/`, `.env`, `data/` nem `sessions/`
     (o `.gitignore` já cobre isso).
3. Se preferir pela linha de comando, dentro desta pasta:
   ```bash
   git init
   git add .
   git commit -m "Conector do Sistema de Lembretes para o Render"
   git branch -M main
   git remote add origin https://github.com/<seu-usuario>/conector-sistema-lembretes.git
   git push -u origin main
   ```

### 2. Criar o serviço no Render (Blueprint)

1. No painel do Render (https://dashboard.render.com), **New +** > **Blueprint**.
2. Conectar o GitHub (se ainda não conectou) e escolher o repositório.
3. O Render lê o `render.yaml` e mostra o serviço
   `conector-sistema-lembretes`, plano **free**, runtime Docker.
4. Confirmar e clicar em **Apply**. O primeiro deploy leva alguns minutos
   (instala o Chromium e as dependências).
5. Quando terminar, o painel mostra a URL, ex.:
   `https://conector-sistema-lembretes.onrender.com`
   (o nome pode mudar — use a URL que o painel mostrar).

> Alternativa sem Blueprint: **New +** > **Web Service** > escolher o
> repositório > Runtime **Docker** > Plan **Free** > `Health Check Path`
> `/health` > criar. Depois configure as variáveis do passo 3.

### 3. Configurar a chave de acesso

No serviço, em **Environment** > **Add Environment Variable**:

- `CONNECTOR_KEY` — gere uma senha longa e secreta. O Blueprint já gera
  uma automaticamente (`generateValue: true`); se preferir a sua, gere com:
  ```bash
  openssl rand -hex 32
  ```
  **Guarde essa chave**: sem ela, o painel do Sistema de Lembretes não
  consegue falar com o conector. Nunca coloque a chave no GitHub nem no
  `render.yaml`.

As outras variáveis já vêm do `render.yaml`: `CHROME_PATH`,
`PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1`, `MAX_CLIENTS=3`.

### 4. Ligar o keep-alive (para não dormir)

Sem isso, o serviço dorme após 15 min sem tráfego. Siga o
[KEEP-ALIVE.md](KEEP-ALIVE.md): criar um cronjob grátis no cron-job.org
pingando `https://<seu-servico>.onrender.com/health` **a cada 10 minutos**
(ou UptimeRobot a cada 5 minutos).

### 5. Conectar o primeiro WhatsApp

Com a URL e a chave em mãos (use `curl` ou o painel do sistema):

```bash
# 1. Cadastrar o cliente (espaço vazio — nenhum dado real inventado).
#    Inclua o whatsapp para poder conectar por código depois.
curl -X POST https://<seu-servico>.onrender.com/clients \
  -H "x-connector-key: <CONNECTOR_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"id":"cliente-01","nome":"Nome do cliente","whatsapp":"81997053323"}'

# 2. Registrar a autorização de leitura do cliente (LGPD)
curl -X POST https://<seu-servico>.onrender.com/client/cliente-01/autorizar \
  -H "x-connector-key: <CONNECTOR_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"consentimento":true}'

# 3. Conectar — escolha UMA das duas formas:
#
# 3a. Por QR Code (precisa de outra tela para escanear):
curl -X POST https://<seu-servico>.onrender.com/client/cliente-01/conectar \
  -H "x-connector-key: <CONNECTOR_KEY>"
curl https://<seu-servico>.onrender.com/qr/cliente-01 \
  -H "x-connector-key: <CONNECTOR_KEY>"
# No celular do cliente: WhatsApp > Aparelhos conectados >
# Conectar um aparelho > escanear o QR (expira em ~20 s)
#
# 3b. Por CÓDIGO de pareamento (sem escanear nada — para quem só tem
#     o celular e não consegue escanear o QR da própria tela):
curl -X POST https://<seu-servico>.onrender.com/client/cliente-01/codigo \
  -H "x-connector-key: <CONNECTOR_KEY>" \
  -H "Content-Type: application/json" \
  -d '{}'
# Responde {"ok":true,"codigo":"XXXX-XXXX", ...}. No celular do cliente:
# WhatsApp > Aparelhos conectados > Conectar um aparelho >
# "Conectar com número de telefone" > digitar o código.
# O código expira em poucos minutos — se vencer, peça outro.
# Se responder 409 ("WhatsApp ainda não está pronto"), aguarde alguns
# segundos e peça o código de novo. O número pode ir no corpo também:
# -d '{"numero":"81997053323"}'
```

Depois de conectado, `GET /status/cliente-01` mostra `conectado` e o
número. A leitura automática passa a registrar mensagens em
`GET /messages/cliente-01` — e o painel do Sistema de Lembretes pode
usar isso para alimentar o Kanban e o resumo da manhã.

## Testar localmente (antes de subir)

```bash
npm install
cp .env.example .env   # edite a CONNECTOR_KEY
npm run check          # node --check server.js
npm start              # abre em http://localhost:3000/health
```

Sem Chromium instalado localmente, o WhatsApp fica como
`whatsapp_indisponivel` e os endpoints de QR respondem com status —
o servidor continua no ar para testar `/health`, `/clients` e `/send`
(o envio recusa sem conexão, como deve ser).

## Limites honestos do plano free — leia antes de vender

- **512 MB de RAM:** Chromium + whatsapp-web.js é pesado. 1 cliente
  funciona; 2–3 já apertam; 10 clientes ao mesmo tempo **não cabem**
  no free. Para escalar, o caminho é plano pago do Render ou VPS.
- **Dorme sem tráfego:** sem o keep-alive, dorme em 15 min. Com o
  ping a cada 10 min, fica acordado — mas um reinício do Render ainda
  pode acontecer.
- **Disco efêmero:** se o serviço for recriado (novo deploy, por
  exemplo), a sessão do WhatsApp cai e o QR precisa ser escaneado de
  novo. Faça backup de `data/` antes de redeploy, se já houver
  mensagens lidas importantes.
- **Sem Postgres aqui de propósito:** o Postgres free do Render expira
  em 30 dias. Os dados ficam em arquivos JSON em `data/` por enquanto.
  Para produção de verdade, o banco precisa ser pago ou externo.
- **Risco de bloqueio:** conexão fora do app oficial tem risco de
  bloqueio da conta do WhatsApp. Comece com 1 cliente, envio manual
  aprovado, e acompanhe se a sessão se mantém.
- **Não é produção 100%:** este pacote é o mínimo viável grátis para
  o conector rodar 24h e o Luiz vender o primeiro cliente. Com 3–4
  clientes pagando, a mensalidade já cobre um plano pago/VPS.

## O que falta (depois deste pacote)

1. Repositório no GitHub com estes arquivos (o Luiz precisa criar/subir).
2. Serviço criado no Render a partir do Blueprint + URL real do serviço.
3. `CONNECTOR_KEY` configurada no Render e guardada.
4. Keep-alive ligado no cron-job.org com a URL real (`/health`, 10 min).
5. Primeiro cliente cadastrado + autorização + conexão no celular dele
   (por QR ou por código de pareamento — ver o passo 5 acima).
6. Ligar o painel do Sistema de Lembretes nesta URL do conector
   (o painel hoje ainda não aponta para cá — é o próximo passo de integração).
