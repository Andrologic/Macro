# Restauration sur place après réinstallation

Utiliser les [prérequis du transfert](transfer.md) et une image Ubuntu 24.04
vérifiée. Une seule VM KVM de 3 Gio suffit. Depuis la racine du dépôt, avec
les dépendances Bun installées et le cache Cargo disponible, lancer les
commandes suivantes en adaptant les chemins et le nom du paquet.

```bash
image=/chemin/vers/noble-server-cloudimg-arm64.img
bun dev/macro-server/build-package.mjs --output dist/macro-server
TMPDIR=/tmp bash dev/macro-server/system-test/transfer.sh --in-place \
  dist/macro-server/macro-server_0.1.8_arm64.deb "$image"
```

La VM utilise un disque différentiel et télécharge les dépendances Ubuntu.
Seule la VM installe et retire le paquet. Le banc lance le service HTTPS
de `services/macro-connect` avec SQLite et des comptes synthétiques. Il génère
une paire Ed25519 dédiée au remplacement. Seule sa partie publique entre dans
la VM, dans `replacementPublicKey`. La signature du paquet, le certificat TLS
et la clé SSH sont aussi éphémères. Laisser `KEEP` indéfini pour supprimer
le répertoire de travail en sortie.

## Vérifications

1. L’appareil de test programme deux rapports. La sauvegarde précède les deux
   échéances. La première instance refuse un retrait sans révocation, puis
   exécute le premier rapport.
2. Après `apt-get remove`, la recette vérifie la disparition du binaire et
   réinstalle le même paquet signé. Elle compare l’identité Linux, la clé
   machine, le marqueur du propriétaire, le compte Linux, la clé scellée et
   la liaison enregistrée dans la base de l’hôte. Le service retrouve son
   premier départ.
3. Le banc révoque l’instance via le magasin administratif local. Il vérifie
   l’accusé de `withdraw`, puis restaure la sauvegarde sur place. L’unité
   refuse de démarrer sous retenue. La confirmation de `resume` conserve
   machine, espace et compte avec une nouvelle instance et une nouvelle clé.
4. L’appareil réautorise la connexion et uniquement le second rapport.
   La première échéance échue est refusée, la deuxième est exécutée une fois.
   Le modèle synthétique compte les appels par clé, indépendamment du retour
   en arrière de la base. Chaque rapport exige deux appels. Après le second
   appel, le banc vérifie aussi que le serveur a enregistré la fin de l’unique
   exécution, avant de lancer le diagnostic.
5. Le banc lance `diagnose`, redémarre la VM, attend un nouvel identifiant
   de démarrage Linux et reconnecte les tunnels. Il relit les départs et
   les exécutions immédiatement après reconnexion et douze secondes plus tard.
   Enfin, service arrêté, `archive-run` déplace le dossier terminé. La recette
   compare le périphérique et l’inode et vérifie que l’historique subsiste.

Les échéances par défaut arrivent après 20 et 95 secondes. Augmenter
`EARLY_S` et `LATE_S` sur une machine lente. Connect et le modèle restent
en marche pendant le redémarrage. Cette observation couvre deux échéances
et la fenêtre indiquée. Elle ne couvre ni une perte de clé ni une restauration
sans accusé.

## Résultat ARM64 du 25 décembre 2026

Les 69 contrôles ont réussi en 216 secondes sous systemd avec le paquet
optimisé 0.1.8 construit depuis `c88b95576`. L’image a été vérifiée avec
la signature Ubuntu et la somme SHA-256 du manifeste.

| Artefact | SHA-256 |
| --- | --- |
| Ubuntu Noble ARM64 | `988fa609ca9078ab9374d7574adb0c86ff108340a1afd24e1131018dcf9fb6c5` |
| Paquet testé | `2ce6ef34b477520d23116e4ba5fc3ee06d1b7f7bcc9980d8263f788a9fc2e769` |

Le retrait avant révocation et les démarrages sous retenue ont rendu 78.
Après révocation, Connect a enregistré l’accusé. La reprise a laissé zéro
mandat actif. Après réautorisation, `diagnose` a rendu 0 avec une exécution
terminée et aucune opération incertaine. Avant et après redémarrage, la base
restaurée indiquait un refus sans exécution et un départ avec exécution
terminée. Les compteurs du modèle sont restés à `[2, 2, 0]` (ancienne clé,
nouvelle clé, autres). L’archivage a rendu 0 et conservé la même entrée
d’historique et le même inode à destination.
