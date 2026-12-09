# Manter o conector acordado no Render free — keep-alive

## Por que o Render dorme?

No plano free, o Render **desliga o serviço depois de 15 minutos sem
receber nenhuma visita** (tráfego de entrada). Quando alguém acessa de novo,
ele acorda em cerca de 1 minuto — mas, enquanto está dormindo:

- o QR Code não é gerado;
- a leitura automática das conversas não acontece;
- mensagens agendadas não saem na hora.

Ou seja: para o Sistema de Lembretes funcionar 24h, o serviço não pode
dormir. A solução é um **ping**: um serviço gratuito que visita o endereço
do conector a cada 10 minutos, antes dos 15 minutos de inatividade.

É o mesmo truque que o Luiz já usou antes com o n8n no Render: o cron
pingando o link para ele não desligar.

## O que o ping visita

```
GET https://conector-sistema-lembretes.onrender.com/health
```

O `/health` é leve, público e não expõe dados de clientes. Ele responde:

```json
{"ok": true, "servico": "conector-sistema-lembretes", "uptimeSegundos": 123, ...}
```

**Importante:** o endereço exato só existe depois do deploy no Render.
O nome do serviço pode mudar — use a URL que o Render mostrar no painel
(`https://<nome-do-servico>.onrender.com/health`).

## Opção 1 — cron-job.org (recomendado, grátis)

1. Criar conta grátis em https://cron-job.org (só e-mail, sem cartão).
2. **Create cronjob** (ou "Criar cronjob").
3. Preencher:
   - **Title:** `conector-lembretes-keep-alive`
   - **Address (URL):** `https://<seu-servico>.onrender.com/health`
   - **Schedule:** a cada **10 minutos** — em "Execution interval",
     escolha `Every 10 minutes` (ou expressão `*/10 * * * *`).
   - Deixar o resto como está (GET, sem login).
4. Salvar e deixar **Enabled** (ligado).
5. Conferir: na lista de cronjobs, o "Last execution" deve mostrar
   sucesso (código 200) a cada 10 minutos.

Pronto: o Render recebe uma visita a cada 10 minutos e não chega aos
15 minutos de inatividade.

## Opção 2 — UptimeRobot (alternativa, grátis)

1. Criar conta grátis em https://uptimerobot.com (só e-mail, sem cartão).
2. **Add New Monitor**:
   - **Monitor Type:** HTTP(s)
   - **Friendly Name:** `conector-lembretes`
   - **URL:** `https://<seu-servico>.onrender.com/health`
   - **Monitoring Interval:** 5 minutos (o plano grátis permite 5 min).
3. Salvar. O UptimeRobot passa a pingar a cada 5 minutos e ainda avisa
   por e-mail se o serviço cair de verdade.

## Opção 3 — script local / outro servidor (opcional)

Se preferir pingar de um computador ou de outro lugar, use o script
`keep-alive.sh` desta pasta. Ele chama `/health` a cada 10 minutos
enquanto estiver rodando — mas ele só funciona enquanto o computador
onde ele roda estiver ligado, então as opções 1 e 2 são melhores.

```bash
# Edite a URL dentro do keep-alive.sh e rode:
bash keep-alive.sh
```

## Como saber se está funcionando

- **No cron-job.org / UptimeRobot:** últimas execuções com sucesso (200).
- **No Render:** Dashboard do serviço > Logs — deve aparecer
  `GET /health` a cada 10 minutos, sem longos períodos sem nada.
- **No conector:** `GET /health` mostra `uptimeSegundos` crescendo sem
  zerar. Se o uptime zera toda hora, o serviço reiniciou (provável falta
  de memória com muitos clientes — ver README.md).

## Limites honestos

- O ping **não transforma o free em plano pago**: se o Render estiver
  sobrecarregado ou o serviço estourar os 512 MB, ele pode reiniciar
  mesmo com o ping. Com 1 cliente, funciona bem; com vários clientes,
  o risco cresce.
- O ping não salva a sessão se o serviço for **recriado** (novo deploy,
  por exemplo): nesse caso o QR precisa ser escaneado de novo, porque
  a sessão fica no disco efêmero do free.
- Se o ping parar (conta do cron-job.org desativada, por exemplo), o
  serviço volta a dormir em 15 minutos. Vale conferir uma vez por semana
  se o cronjob ainda está "Enabled" e com execuções recentes.
