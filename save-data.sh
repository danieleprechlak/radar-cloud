#!/usr/bin/env bash
# Salva data/db.json no repositório.
# Para o repositório NÃO crescer a cada execução, o commit de dados anterior é SUBSTITUÍDO (amend + push forçado seguro),
# desde que ele seja o último commit. Se você mesmo fez um commit depois (ex.: editou watch.json), cria um commit novo.
set -e
MSG="dados: atualizacao automatica"
BRANCH="${GITHUB_REF_NAME:-main}"
git config user.name "radar-bot"
git config user.email "radar-bot@users.noreply.github.com"
git add data/db.json
if git diff --cached --quiet; then echo "Sem mudanças nos dados."; exit 0; fi
if [ "$(git log -1 --pretty=%s)" = "$MSG" ]; then
  # O checkout do GitHub é "raso" (só o último commit). Busca também o commit anterior, senão o commit
  # substituído ficaria sem "pai" e o histórico do repositório seria cortado.
  git fetch --quiet --depth=2 origin "${BRANCH}"
  git commit --amend -m "$MSG" --quiet
  git push --force-with-lease origin "HEAD:${BRANCH}"
else
  git commit -m "$MSG" --quiet
  git push origin "HEAD:${BRANCH}"
fi
echo "Dados salvos."
