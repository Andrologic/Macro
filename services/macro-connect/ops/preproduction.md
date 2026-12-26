# Préproduction sur un hôte dédié

La [recette locale](../../../docs/macro-server/recette-parcours-personnel.md)
associe Macro `abb53ccb4` au service de comptes `f0e248c02`, qui intègre
`ca85c8d33`. Elle utilise deux noms de test et simule GitHub. Vérifier
l’application OAuth et les certificats du déploiement avant d’inviter un testeur.

## Préparer hors ligne

Depuis ce dossier, définir `accounts` sur la livraison de comptes intégrant
`ca85c8d33`, `public` et `internal` sur deux noms DNS distincts en minuscules,
`client_id` sur l’identifiant **public** de l’application OAuth GitHub de
recette. Python 3.10+ suffit. Le premier appel vérifie les paramètres et
l’empreinte du modèle des comptes en mémoire, sans réseau ni écriture.
Le deuxième teste aussi les refus et le rendu dans un répertoire temporaire.

```bash
template="$accounts/ops/nginx/pilot.conf.example"
python3 -B prepare.py "$template" "$public" "$internal" "$client_id"
bash check.sh "$template"
```

Pour produire une livraison, choisir pour `out` un nouveau dossier absolu
hors dépôt. Conserver les versions des deux applications et ce dossier
ensemble. Le générateur ne vérifie ni le reste de la livraison des comptes,
ni la validité de l’application GitHub.

```bash
python3 -B prepare.py "$template" "$public" "$internal" "$client_id" --output "$out"
```

## Préparer Desktop pour la même origine

Depuis la racine de Macro, utiliser un profil de test et le même nom public
que pour la passerelle. Fournir l’origine HTTPS en minuscules, sans port,
chemin ni barre finale. Elle concerne les nouvelles connexions. Les réglages
indiquent l’origine d’essai et conservent celle d’une session existante.
Le mode de compilation standard ignore cette variable.

Exemple pour un exécutable de développement Linux avec les dépendances
de [Desktop](../../../DEVELOPMENT.md) déjà installées. Compiler le runtime
IA de la machine au préalable avec `bun run build:ai-runtime`. Réserver un
dossier de compilation à cet essai.

```bash
set -e
qa=$(mktemp -d)
export CARGO_TARGET_DIR="$qa/target"
MACRO_CONNECT_PREPRODUCTION_ORIGIN="https://${public:?}" NODE_ENV=production \
  node node_modules/vite/bin/vite.js build --mode macro-preproduction --outDir "$qa/ui"
config=$(node -e '
  const qa = require("./src-tauri/tauri.qa.conf.json");
  qa.build = { frontendDist: process.argv[1] };
  console.log(JSON.stringify(qa));
' "$qa/ui")
TAURI_CONFIG="$config" cargo build --locked --manifest-path src-tauri/Cargo.toml \
  -p macro --bin macro --features custom-protocol
```

Le programme `$qa/target/debug/macro` embarque cette interface avec
l’identifiant de Macro Connect QA et les mises à jour désactivées. Exécuter
le test dans un compte système dédié. Utiliser aussi `--relay "https://$public"`
pour la [commande d’installation du serveur](../../../docs/macro-server/installation.md).
Ne jamais distribuer cette compilation comme version publique.

## Préparer la cible

- Linux avec systemd prenant en charge `LoadCredential` et `%d`, Nginx
  avec SSL, proxy et limitation du débit dans `/usr/sbin/nginx`, Node
  maintenu ≥ 24.14.0 et Bun 1.3.14 dans `/usr/local/bin`. Horloge synchronisée. Prévoir Bash, Python 3.10+, ss et sqlite3 pour les contrôles.
  Réserver trois utilisateurs système sans connexion et leurs groupes
  homonymes, `macro-edge`, `macro-accounts`, `macro-connect`. Créer le groupe
  vide `macro-deletion`. Les unités seules attribuent ce groupe.
- Installer en lecture seule sous `/opt/macro` la copie Macro avec contrats,
  service et dépendances (`bun install --frozen-lockfile` en préparation).
  Sous `/opt/accounts`, livrer la copie complète créée par
  `node ops/prepare-release.mjs "$destination"` depuis une révision propre
  des comptes, sur la même plateforme et ABI. Vérifier `RELEASE.json`,
  `.next`, `node_modules` avec `tsx`, les sources et contrats. Rendre les
  copies traversables par leurs utilisateurs, y compris Macro par les comptes.
  Autoriser uniquement `macro-accounts` à écrire dans `/opt/accounts/.next/cache`
  si nécessaire. Exclure les fichiers `.env*` locaux et les préchargements Node.
- Réserver TCP 443 IPv4 à cette unité Nginx, sans autre proxy ni CDN.
  Le nom public doit joindre cette même écoute depuis les clients **et**
  depuis le relais pour `/pilot/v1/me`. Le nom interne doit résoudre sur
  l’hôte exclusivement vers `127.0.0.1`. Réserver 8444, 3000 et 8787 à la
  boucle locale. Ne pas publier d’enregistrement AAAA sans écoute IPv6 correspondante.
- Activer Device Flow sur l’application OAuth de recette. Autoriser les
  sorties HTTPS vers `github.com` et `api.github.com`. Le service utilise
  le client ID et le User-Agent de `accounts.env`, sans secret OAuth ni
  callback pour le [parcours natif](../../../docs/macro-pilot/native-transport.md).
- Provisionner hors Git les fichiers suivants, avec des répertoires parents
  contrôlés par root sauf le dossier d’état privé des comptes. Les deux valeurs
  applicatives sont indépendantes, chacune de 32 octets aléatoires encodés
  en base64url sans remplissage. Ne jamais les régénérer au redémarrage.

| Chemin | Propriétaire et mode | Contenu |
| --- | --- | --- |
| `/etc/macro-connect/` | root 0755 | Configuration et fichiers ci-dessous |
| `public.pem`, `internal.pem` | root 0644 | Deux chaînes TLS distinctes, SAN respectifs, chaîne publique reconnue par Bun et les clients |
| `public.key`, `internal.key` | root:macro-edge 0640 | Clés TLS correspondantes |
| `internal-ca.pem` | root 0644 | Autorité du certificat interne pour le relais et la sonde |
| `status-token` | root 0600 | Jeton de statut fourni à Connect via systemd |
| `/var/lib/macro-accounts/` | macro-accounts 0700 | Volume local durable, comme `/var/lib/macro-connect/` créé par systemd |
| `/var/lib/macro-accounts/status-token` | macro-accounts 0600 | Même jeton de statut |
| `/var/lib/macro-accounts/key` | macro-accounts 0600 | Clé persistante des comptes |

## Activer et contrôler

Sur la cible préparée, en administrateur, depuis ce dossier. Pour une mise
à jour, arrêter d’abord les unités comme indiqué en fin de procédure.

```bash
set -eu
install -m 0644 "$out"/*.service /etc/systemd/system/
install -m 0644 "$out"/*.conf /etc/macro-connect/
install -m 0600 "$out"/*.env /etc/macro-connect/
install -m 0755 "$out/macro-confirm-deletion" /usr/local/bin/
systemd-analyze verify /etc/systemd/system/macro-{accounts,connect,edge}.service
systemctl daemon-reload
systemctl enable --now macro-connect macro-accounts macro-edge
for unit in macro-connect macro-accounts macro-edge; do systemctl is-active "$unit"; done
ss -lnt
for attempt in {1..30}; do
  if python3 -B probe.py "$public" --local; then break; fi
  if [ "$attempt" = 30 ]; then exit 1; fi
  sleep 1
done
```

Le démarrage Nginx lance `nginx -t` sous son identité avec les deux paires
TLS. La boucle attend la disponibilité des applications pendant 30 essais. Vérifier chaque unité et chaque adresse
d’écoute. La sonde locale contrôle les deux chaînes TLS, le socket de retrait,
les refus sans authentification et le statut d’un identifiant aléatoire
inconnu. Elle ne demande aucune suppression. Depuis un réseau extérieur,
exécuter aussi `python3 -B probe.py "$public"` avec les deux scripts Python.
Attendre les états `alive` et `ready`, 401 sur `/me`, 404 sur le statut
public et les quatre extensions du relais, dont la lecture des droits de
l’appareil. Aucune redirection n’est suivie.

Superviser les sorties non nulles des sondes, les redémarrages et les échecs
des trois unités, les expirations des deux certificats et l’espace disque.
Après renouvellement, `systemctl reload macro-edge` teste puis recharge les
certificats. Refaire les sondes. Après changement de CA ou de jeton, mettre
à jour les deux côtés puis redémarrer les applications concernées.
Surveiller les 429 et 5xx par service dans
`/var/lib/macro-edge/logs/macro-services.log`, prévoir rotation et réouverture
par SIGUSR1 du maître. Examiner localement `journalctl -u macro-accounts`
pour `failed`, `connect_deletion` avec `retry` répété ou `not_configured`.
Ne pas exporter de journaux bruts, codes, liens, identifiants ou jetons.

## Recette avec autorisation et comptes jetables

Le [banc isolé](../../../dev/macro-server/system-test/account-lifecycle.md)
exécute le générateur, les trois unités et la sonde ci-dessus sur les ports
443 et 8444. Il utilise deux noms locaux avec des autorités de test. Après
le premier contrôle et le rechargement du proxy, la VM seule précharge un
faux GitHub et avance son horloge. En préproduction, conserver l’horloge
réelle et le démarrage direct de Node avec `--import tsx ops/pilot-server.mjs`.
Les sondes seules ne prouvent ni l’authentification GitHub ni la reprise des retraits.

1. Depuis Desktop, utiliser l’origine publique, saisir le code sur
   `https://github.com/login/device`, vérifier le compte proposé avant
   confirmation. Associer une instance puis répéter avec un compte témoin.
   Vérifier l’isolement, une attente de 60 s et un renouvellement des droits
   sans Desktop. Vérifier le trafic `status` 200 hors périodes de sonde.
2. En fenêtre de maintenance, relever les associations, droits et retraits,
   redémarrer l’hôte et comparer après les sondes. Vérifier une opération
   autorisée sur chaque instance sans nouvelle association. Une livraison
   en vol peut être perdue.
3. Seulement sur le compte jetable dont la suppression est autorisée,
   arrêter `macro-connect`, supprimer le compte Macro via les comptes,
   attendre `retry`. Vérifier une tâche en attente. Relancer le relais et
   redémarrer les comptes. Attendre `confirmed` et la disparition de la tâche.
   Le délai de reprise passe de 5 s à 10 min au maximum. Ne jamais substituer
   `withdraw-account` à la commande du transmetteur.
4. Garder l’instance retirée hors ligne jusqu’à la confirmation du relais.
   Observer la révocation puis, après reconnexion, l’accusé signé.
   Comparer les dates après redémarrage. Vérifier le refus de l’ancienne
   session, le renouvellement du témoin et la purge sur l’instance seulement
   à l’échéance annoncée. Un 401 ou un statut inactif ne confirme aucune purge.

Sur cette cible isolée, comparer les résultats suivants avant et après
chaque étape, sans extraire d’identifiants. Les dates sont en millisecondes.
La dernière colonne peut rester vide jusqu’à la reconnexion.

```bash
sqlite3 -readonly /var/lib/macro-accounts/accounts.sqlite \
  "SELECT count(*) FROM pilot_records WHERE kind='connect_deletion';"
sqlite3 -readonly /var/lib/macro-connect/connect.db \
  'SELECT withdrawn_at, confirmed_at, revoked_at, acknowledged_at
   FROM withdrawn_accounts LEFT JOIN account_deletions USING(account_id)
   LEFT JOIN instances USING(account_id) ORDER BY withdrawn_at, associated_at;'
```

## Mise à jour et retour arrière

Fermer les entrées avec `systemctl stop macro-edge`, puis arrêter
`macro-accounts` et enfin `macro-connect`. Conserver hors livraison les deux
bases avec leurs fichiers SQLite associés, les clés, les origines et la file
de retraits. Sauvegarder l’état arrêté et les configurations sous contrôle
privé avant migration. Vérifier sur copie la compatibilité des deux schémas
avec les versions de repli. Réinstaller les deux copies et les fichiers
d’exploitation compatibles, puis reprendre l’activation et les contrôles.
Ne jamais ouvrir deux versions sur la même base. En cas d’incompatibilité
ou de perte de prise en charge des retraits, garder l’entrée fermée et
corriger la livraison. Restaurer une ancienne base pourrait réactiver des
droits révoqués ou perdre une suppression.
