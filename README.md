# Jogo Oficial do Claudio Lagosta — servidor público com paywall por IP

Servidor Node puro (sem dependências) que serve o jogo e controla o paywall
no servidor, pelo IP real de quem acessa:

- **5 minutos grátis acumulados por IP** (só conta enquanto está jogando —
  o cliente manda heartbeat a cada ~5s com a partida rodando e a aba visível;
  o servidor credita o tempo real decorrido, com teto por heartbeat).
- Acabou o tempo: tela de bloqueio com pagamento de **R$ 19,99** pelo link da
  Cakto (`https://pay.cakto.com.br/8dn96as_1503210` — confira se o produto
  nesse link já foi alterado para o jogo/R$ 19,99 antes de divulgar).
- **Liberação** pelo código do dono (`ADMIN_CODE`) digitado na tela de
  bloqueio, ou pelos endpoints admin abaixo. Sem webhook da Cakto, o
  pagamento **não libera sozinho**: quem pagou te avisa, você confirma e
  passa o código (ou libera o IP dele).
- O IP é guardado só como hash SHA-256 com sal, em arquivo JSON.
- O HTML do jogo (`public/index.html`, cópia do export atual) **não é
  alterado**: o servidor injeta `paywall-client.js` ao entregar a página.
  Câmera, explosão e jogabilidade ficam exatamente como estavam.
  Para atualizar o jogo, substitua `public/index.html` pelo export novo
  e faça deploy de novo.

## Variáveis de ambiente

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `3000` | Porta (Render/Railway definem sozinhos) |
| `ADMIN_CODE` | *(vazio = liberação desligada)* | Código secreto de liberação do dono |
| `IP_HASH_SALT` | texto de exemplo | Sal do hash de IP — troque por texto aleatório longo |
| `FREE_SECONDS` | `300` | Segundos grátis por IP (300 = 5 min) |
| `PRICE_LABEL` | `R$ 19,99` | Preço mostrado na tela de bloqueio |
| `PAYMENT_URL` | link da Cakto acima | Botão de pagamento |
| `TRUST_PROXY` | `1` | `1` atrás de proxy (Render/Railway): IP vem de `X-Forwarded-For`. Use `0` se expuser o Node direto na internet, senão dá para falsificar o IP no header |
| `DATA_FILE` | `./data/paywall.json` | Arquivo de persistência — aponte para disco persistente |
| `GAME_HTML` | `./public/index.html` | Caminho alternativo do HTML do jogo |

## Rodar local

```bash
cd jogo-claudio-lagosta-server
ADMIN_CODE=meu-codigo-secreto npm start
# abre http://localhost:3000  (healthcheck: http://localhost:3000/healthz)
```

## Deploy no Render

1. Suba esta pasta para um repositório Git (GitHub) — sem o `data/*.json`.
2. No Render: **New → Blueprint** e aponte para o repositório (o
   `render.yaml` já configura serviço, healthcheck `/healthz` e disco).
   Ou **New → Web Service** manual: runtime Node, build vazio/`true`,
   start `node server.js`.
3. Defina `ADMIN_CODE` no painel (Environment) com um código secreto.
4. **Disco persistente é obrigatório para o bloqueio valer**: sem disco
   (plano free), `paywall.json` some a cada deploy/restart e todo IP ganha
   5 minutos novos. O `render.yaml` já pede um disco de 1 GB em
   `/var/data` (plano starter/pago) e `DATA_FILE=/var/data/paywall.json`.
5. O link público sai como `https://jogo-claudio-lagosta.onrender.com`
   (ou o domínio que você conectar). É esse link que vai para os jogadores —
   todos no mesmo link, sala pelo código de 2 números como já é hoje.

## Deploy no Railway

1. Suba esta pasta para um repositório Git.
2. No Railway: **New Project → Deploy from GitHub repo**. O Railway detecta
   Node e usa `npm start` (o `Procfile` também está incluído).
3. Em **Variables**, defina `ADMIN_CODE`, `IP_HASH_SALT` e as demais da
   tabela acima. A `PORT` o Railway injeta sozinho.
4. Adicione um **Volume** ao serviço (ex.: montado em `/data`) e defina
   `DATA_FILE=/data/paywall.json`. Sem volume, vale o mesmo aviso do
   Render: os dados somem a cada deploy.
5. Em **Settings → Networking**, gere o domínio público
   (`*.up.railway.app`) ou conecte domínio próprio. HTTPS é automático —
   necessário para a câmera do celular funcionar.

## API

| Rota | Método | O que faz |
|---|---|---|
| `/` | GET | Página do jogo (com cliente do paywall injetado) |
| `/healthz` | GET | Healthcheck |
| `/api/paywall/status` | GET | Tempo usado/restante, bloqueado ou liberado, preço e link — pelo IP de quem chama |
| `/api/paywall/heartbeat` | POST | Credita tempo jogado do IP (chamado pelo cliente a cada ~5s jogando) |
| `/api/paywall/unlock` | POST `{code}` | Libera o IP de quem chama se o código for o `ADMIN_CODE` (máx. 5 erros/min por IP) |
| `/api/admin/stats` | GET | Totais de IPs/bloqueados/liberados — header `x-admin-code` |
| `/api/admin/unlock-ip` | POST `{ip}` | Libera um IP específico — header `x-admin-code` |
| `/api/admin/reset-ip` | POST `{ip}` | Apaga o registro de um IP (volta a ter 5 min) — header `x-admin-code` |

Exemplo (liberar o IP de um cliente que pagou):

```bash
curl -X POST https://SEU-DOMINIO/api/admin/unlock-ip \
  -H "x-admin-code: SEU_CODIGO" -H "Content-Type: application/json" \
  -d '{"ip":"203.0.113.10"}'
```

## Limites honestos (para não prometer o que não entrega)

- **IP não é identidade perfeita**: trocar de rede (Wi-Fi ↔ 4G), usar VPN
  ou reiniciar o roteador muda o IP e rende novos 5 minutos. E quem divide
  o mesmo Wi-Fi divide o mesmo IP/tempo. É o bloqueio que foi pedido, mas
  ele segura o jogador comum, não quem quer burlar de propósito.
- **O jogo continua sendo uma página estática**: quem baixar o HTML e
  hospedar por conta própria joga sem paywall. O bloqueio vale para quem
  joga pelo seu link oficial.
- **Pagamento não libera sozinho** sem webhook da Cakto: a liberação é
  manual pelo código/IP. Se as vendas crescerem, o próximo passo é ligar o
  webhook da Cakto para liberar automático.
- Persistência em JSON aguenta bem o começo (milhares de IPs); se crescer
  muito, migrar para banco de verdade.
