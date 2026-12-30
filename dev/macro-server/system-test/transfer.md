# Transfert entre deux VM avec Macro Connect local

Depuis la racine du dépôt, disposer des [prérequis de la recette système](../../../docs/macro-server/installation.md#recette-système-q4)
et de son image Ubuntu 24.04 vérifiée, de même architecture que l’hôte.
Prévoir deux VM de 3 Gio, Bun avec les dépendances du dépôt, OpenSSL, Cargo
avec ses dépendances en cache et les outils de construction Debian. Les VM
téléchargent leurs dépendances Ubuntu. Seules les VM installent le paquet
et redémarrent.

```bash
image=/chemin/vers/noble-server-cloudimg-arm64.img
mkdir -p tmp
bun dev/macro-server/build-package.mjs --output dist/macro-server
TMPDIR="$PWD/tmp" bash dev/macro-server/system-test/transfer.sh --connect \
  dist/macro-server/macro-server_0.1.8_arm64.deb "$image"
```

Utiliser le nom du paquet annoncé par la construction. Le chemin temporaire
doit être court pour les sockets Unix. La recette crée ses propres clés de
signature et deux disques différentiels. Elle efface son répertoire temporaire
en sortie. Ne pas publier les fichiers de travail si on les conserve avec
`KEEP=1`.

## Ce que mesure la recette

Le [scénario historique](../relay/attestations.md#transfert-entre-deux-machines-associées)
reste accessible sans `--connect`. Avec cette option, les VM ne reçoivent pas le
binaire de test de reprise. Elles lancent `withdraw` et `resume` du paquet sous
le compte de chaque espace avec sa clé systemd. Le lien de la cible passe par
un tube privé. La recette attend un nouveau refus `FORMER_SERVER_ACTIVE` à
chaque étape, au rythme des tentatives de la commande Rust.

1. Avant révocation, la source refuse le retrait avec `proof_refused` et garde
   ses deux mandats. La cible restaurée reste bloquée après confirmation.
2. Le tunnel de la source vers Connect est coupé avant la révocation. Son
   modèle reste accessible. Sans accusé, seule la source traite la première
   échéance. La cible garde sa retenue.
3. Après rétablissement du tunnel, le retrait ferme la source. Connect
   conserve l’accusé dans SQLite. La cible reprend sans mandat actif.
   L’appareil réautorise la connexion et le second rapport à échéance inchangée.
4. La cible refuse la première échéance et exécute la seconde une seule fois.
   Si cette exécution est encore en cours, le banc attend que le serveur
   enregistre sa fin. Une exécution absente ou en double échoue dès la lecture.
   Après changement des deux identifiants de démarrage Linux, la recette relit
   les départs et les exécutions. Elle attend encore 12 secondes et vérifie
   les compteurs du modèle, deux appels par machine et aucun autre.

Les échéances par défaut arrivent 45 et 100 secondes après publication.
Sur une machine lente, augmenter `EARLY_S` et `LATE_S` ensemble.

## Simulations et limites

Le [banc Connect](../../../services/macro-connect/test/support.ts) lance le
service HTTPS avec son stockage SQLite et un service de comptes synthétiques.
Le pilote révoque directement via le magasin administratif. Il utilise les
services Desktop et un binaire Rust de test pour simuler l’appareil, sans
interface graphique. Le modèle local répond par deux appels d’outil prédéfinis.
Les tunnels SSH et le certificat éphémère restent locaux.

Connect et le modèle restent en marche pendant les deux redémarrages.
Le test observe deux échéances et une fenêtre après redémarrage. Le délai
de 24 heures sans accusé relève des [tests de reprise](../relay/attestations.md),
sans attente de 24 heures dans les VM.

## Résultat ARM64 du 25 décembre 2026

Avec la [fermeture automatique](../../../docs/macro-server/connect.md#retrait-confirmé-par-connect),
les 68 contrôles ont réussi avec `--connect`. La source retirée ne démarre que pour
confirmer de nouveau son arrêt, puis se termine avec le code 78. Le parcours
historique n’a pas été rejoué.

## Résultat ARM64 du 24 décembre 2026

Avec le paquet optimisé 0.1.8 construit depuis `9824b9c18`, les 68 contrôles
ont réussi en 212 secondes avec `--connect`. Le parcours historique a réussi
ses 68 contrôles en 192 secondes avec le même paquet. Dans les deux cas,
après redémarrage, la source a refusé le démarrage du service (78), la cible
a conservé une seule exécution terminée et les compteurs sont restés à
`[2, 2, 0]` (source, cible, autres).
