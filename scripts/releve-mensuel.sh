#!/usr/bin/env bash
# Une partie du relevé mensuel (.github/workflows/referentiels.yml) :
#   scripts/releve-mensuel.sh referentiels | enjeux
#
# Le planning passe chaque jour du 1er au 7 du mois et s'arrête au premier succès.
# - Déjà relevé ce mois-ci : rien à faire (un lancement à la main relève toujours).
# - Source muette ou en maintenance avant le 7 : simple avertissement, nouvel essai
#   le lendemain ; le 7, c'est un échec.
# - Tout autre arrêt (valeur douteuse, page au format inattendu) : échec aussitôt.
# Dans tous les cas le fichier en place reste inchangé.
set -o pipefail
partie=$1
DERNIER_JOUR=7
jour=$(date -u +%-d)

releve=$(grep -oE '"releve_le": ?"[0-9-]+"' "data/$partie.json" | head -1 | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}')
if [ "$GITHUB_EVENT_NAME" = schedule ] && [ "${releve%-*}" = "$(date -u +%Y-%m)" ]; then
  echo "$partie : déjà relevé le $releve."
  exit 0
fi

journal=$(mktemp)
npm run "$partie" 2>&1 | tee "$journal" && exit 0

# « Unexpected token '<' » : une page web (maintenance) au lieu des données.
if grep -qE "injoignable|Unexpected token '<'|fetch failed|aborted due to timeout" "$journal" && [ "$jour" -lt "$DERNIER_JOUR" ]; then
  echo "::warning::$partie : source muette ou en maintenance, nouvel essai demain. Les données du $releve restent en place."
  exit 0
fi
exit 1
