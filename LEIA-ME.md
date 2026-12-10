# Radar Shopee — Monitor na nuvem (grátis, sem seu computador ligado)

Roda sozinho **2 vezes por dia (08:00 e 20:00, horário de Brasília)** no GitHub Actions:
busca suas keywords na **API oficial de Afiliados**, guarda o histórico (preço, desconto, comissão) e
**te manda no Telegram as melhores oportunidades já com link curto de afiliado**.
A extensão do Firefox sincroniza esse histórico quando você abre o "Histórico".

> ⚠️ **Antes de começar:** se você colou o Secret da API em algum chat, gere um **novo Secret** no painel de
> Afiliados da Shopee e use o novo aqui. Nunca coloque o Secret em arquivo nenhum: só nos "Secrets" do GitHub (passo 4).

## Atualizando uma versão já instalada
Para atualizar, extraia o ZIP novo e, no GitHub, use **Add file ▸ Upload files** para enviar **`monitor.cjs`** e a **pasta `lib`**
(arquivos com o mesmo nome são substituídos). Não mexa em `watch.json`, `data/` nem nos Secrets.

## Passo 1 — Criar o repositório
1. Crie uma conta grátis em github.com (se ainda não tiver).
2. Clique em **New repository**. Nome sugerido: `radar-cloud`.
3. Escolha **Public** (veja "Público ou privado?" abaixo) e clique em **Create repository**.

## Passo 2 — Enviar os arquivos
1. Extraia este ZIP no computador.
2. No repositório: **Add file ▸ Upload files** e arraste **todo o conteúdo** da pasta (inclusive a pasta oculta `.github`).
3. Clique em **Commit changes**.

Se a pasta `.github` não subir (alguns sistemas a escondem): **Add file ▸ Create new file**, digite exatamente
`.github/workflows/monitor.yml` no nome, cole o conteúdo do arquivo `LEIA-ME_copie-para-.github-workflows-monitor.yml` e faça o commit.

## Passo 3 — Escolher o que monitorar
Abra `watch.json` no GitHub, clique no lápis ✏️ e edite:
```json
[
  { "keyword": "cama pet", "pages": 1 },
  { "keyword": "fone bluetooth", "pages": 2 }
]
```
`pages`: 1 página = 60 produtos (máx. 5). Use `"enabled": false` para pausar uma keyword.

## Passo 4 — Colocar os segredos
No repositório: **Settings ▸ Secrets and variables ▸ Actions ▸ New repository secret**. Crie:

| Nome | Valor |
|---|---|
| `SHOPEE_APP_ID` | seu App ID da API de Afiliados |
| `SHOPEE_SECRET` | seu Secret (o **novo**) |
| `TELEGRAM_BOT_TOKEN` | token do seu bot (veja abaixo) |
| `TELEGRAM_CHAT_ID` | seu ID de chat (veja abaixo) |

**Telegram (3 minutos):**
1. No Telegram, converse com **@BotFather** ▸ `/newbot` ▸ siga os passos ▸ ele entrega o **token**.
2. Abra o seu bot e envie qualquer mensagem (ex.: "oi").
3. No navegador, abra `https://api.telegram.org/bot<SEU_TOKEN>/getUpdates` e procure `"chat":{"id":123456789`. Esse número é o `TELEGRAM_CHAT_ID`.
   (Para postar num canal, adicione o bot como administrador e use `@nomedocanal` como ID.)

## Passo 5 — Testar agora
Aba **Actions ▸ Radar Shopee - monitor ▸ Run workflow**. Em ~1 minuto deve aparecer ✅ e chegar a mensagem no Telegram.
Se aparecer ❌, abra a execução: a mensagem de erro explica (ex.: segredo errado).
A partir daí ele roda sozinho nos horários agendados (o GitHub pode atrasar alguns minutos).

## Passo 6 — Ver os dados na extensão
Na extensão (versão 1.50+): **Histórico ▸ Conta de afiliado**, preencha **Nuvem: repositório** (`seuusuario/radar-cloud`) e salve.
A extensão sincroniza ao abrir o Histórico (ou clique em **☁️ Sincronizar nuvem**).
> Se você ativou o monitor **dentro da extensão** para as mesmas keywords, pause-o: a nuvem já faz esse trabalho.

## Público ou privado?
- **Público (recomendado):** o uso do GitHub Actions é gratuito em repositórios públicos. Consequência: o arquivo
  `data/db.json` (suas keywords e os preços coletados) fica visível a qualquer pessoa. **Segredos não ficam expostos**
  (ficam nos Secrets), e o script não grava nem o link de afiliado completo no repositório.
- **Privado:** o plano grátis inclui uma cota de minutos, mas há relatos divergentes sobre agendamentos (`cron`) em
  repositórios privados de contas gratuitas. Se escolher privado e a execução automática não aparecer no horário,
  volte para público. Para a extensão ler um repositório privado, crie um token em
  **Settings (da sua conta) ▸ Developer settings ▸ Fine-grained tokens**, só para este repositório, com
  **Contents: Read-only**, e cole no campo "Nuvem: token".

## Limites e cuidados
- O GitHub **pausa agendamentos de repositórios públicos sem nenhuma atividade por 60 dias**. Como o monitor grava
  o histórico a cada rodada, isso tende a não ocorrer; se acontecer, clique em **Run workflow** uma vez.
- O horário do agendamento é aproximado (fila do GitHub).
- Dados crescem com o tempo (mantém até 120 dias por produto); para poucas keywords fica em poucos MB.
- Esta integração segue a documentação pública da API; foi testada com servidor simulado.
  Confirme na primeira execução real (Passo 5).
- Respeite as regras do programa de afiliados da Shopee e identifique seus links como de afiliado.
