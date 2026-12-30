# Serveur personnel · recette du parcours

**29 décembre 2026 · essais accompagnés.**
Le propriétaire peut désormais passer du brouillon à la bonne fiche dans
Operate, vérifier les effets d’un lancement et retrouver le rapport au centre.
Pour ouvrir le libre-service, il reste à distribuer les paquets par un canal
officiel et à valider [Macro Connect avec des comptes réels](cahier-des-charges-connect.md#recette-de-mise-à-disposition).

## Fermeture du client macOS pendant une exécution sur le DGX

Le 28 décembre, le client natif issu de `919bad328` a utilisé un profil
isolé, une autorisation GitHub réelle et un relais de recette en HTTPS
via un tunnel privé. L’association a nécessité une intervention sur le
serveur de recette. Les actions dans Architect et Operate ont été effectuées
dans la fenêtre Tauri, sans pilote de test intégré.

1. **Architect.** Créer un projet, importer douze lots fictifs et une étape
   de synthèse, enregistrer la version 1 et vérifier le modèle local avant
   de déployer. Le sélecteur macOS a laissé « Ouvrir » grisé pour l’archive
   `.agsdl`. L’import du dossier contenant les mêmes fichiers a fonctionné.
2. **Operate.** Lancer une fois, attendre « En cours », fermer le client et
   vérifier la sortie du processus. Comparer les heures de début et de fin
   côté serveur à celle de la fermeture. Rouvrir le même profil et lire
   le rapport de la bonne exécution, identifiée par son heure de départ.

Le premier essai a donné le total attendu malgré un premier lot sans
résultat exploitable. Le message de départ fourni à l’agent d’entrée
remplaçait sa consigne, et la synthèse disposait déjà des douze valeurs.
Le contrôle a donc porté sur chaque résultat intermédiaire.

Après correction du message de départ sur le même déploiement, le client a
quitté après la sixième étape. Le DGX a terminé les sept suivantes, dont
la synthèse, en 8,3 secondes après la fermeture. Les douze résultats
correspondaient aux lots et le rapport affichait 50 commandes. Une seule
exécution a été enregistrée par révision, sans horaire. À chaque réouverture,
le rapport était accessible sans nouvelle autorisation GitHub.

Le Mac est resté allumé et le tunnel est resté ouvert.

## Départ planifié sur le DGX avec le client macOS fermé

Le 28 décembre, la sélection directe de la même archive `.agsdl` dans le
sélecteur macOS a permis de créer un second blueprint. Après recompilation,
« Rétablir la connexion » a relu dans le trousseau les quatre éléments de la
session et de l’association au serveur, avec l’accord du propriétaire et
sans nouvelle connexion GitHub.

Dans Architect, vérifier que le plan affiche la consigne du premier lot
suivie du complément saisi, sans répéter la consigne dans ce complément.
Cette composition concerne les consignes littérales des agents d’entrée
avec un message libre. Les formulaires et les entrées JSON conservent
leur format. Déployer la version 1 sur le serveur de recette, puis utiliser
« Planifier chaque jour » dans Operate. Vérifier la première échéance sur
le serveur et horodater la sortie du client avant cette échéance.

Le client a quitté 128 secondes avant l’échéance. Le serveur a démarré
une seule exécution 2,037 secondes après l’heure prévue et l’a terminée
en 16,967 secondes. Le premier agent a reçu une seule fois la consigne et
le complément. Les douze lots ont chacun produit le résultat attendu.
À la réouverture du même binaire, le trousseau a autorisé les lectures
sans nouvelle intervention. Operate affichait le rapport de cette exécution
avec 12 lots et 50 commandes.

Le serveur avait calculé le prochain départ pour le lendemain à la même
heure locale. « Effacer l’horaire » a retiré la récurrence tout en conservant
le rapport. Le serveur ne contenait ensuite aucun horaire de recette.
Le Mac et le tunnel sont restés actifs. Cet essai ne couvre ni un deuxième
départ le lendemain, ni une coupure réseau, ni le renouvellement des droits
après 24 heures.

## Coupure de la liaison entre le client macOS et le relais

Le 28 décembre, un nouvel horaire quotidien sur le même déploiement a été
confirmé dans Operate. La fermeture du tunnel privé a coupé la seule voie
d’accès du client de recette au relais. Après actualisation, Operate indiquait
« Hors ligne » et conservait l’heure du prochain départ. Le client a quitté
plus de trois minutes avant l’échéance. Le réseau du Mac est resté disponible
pour les autres usages et le DGX a conservé sa propre liaison avec Connect.

Le premier départ a eu lieu 3,552 secondes après l’échéance. Les sondes
locales espacées de trois secondes ont toutes constaté un refus de connexion
avant, pendant et après les 28,232 secondes de travail. Le serveur a enregistré
une seule exécution, douze résultats conformes et un total de 50 commandes.
L’échéance suivante tombait après l’expiration initiale du mandat et des droits
de l’espace.

## Renouvellement et reconnexion après 24 heures

Les 28 et 29 décembre 2026, le DGX a enregistré 366 relevés sans erreur
de lecture. Les dates de validation du mandat et des droits de l’espace
ont chacune progressé 52 fois avant le retour du client. Le deuxième départ
a eu lieu 1,937 seconde après l’échéance, 24 heures après le premier créneau.
Les douze lots et le total de 50 commandes étaient de nouveau conformes.

Après rétablissement du tunnel, le même client a relu les quatre éléments
du trousseau sans intervention ni nouvelle autorisation GitHub. Les deux
rapports de 1 h 14, heure de Paris, étaient accessibles dans Operate.
Après retrait de la récurrence, le serveur a confirmé deux exécutions
distinctes et terminées pour cet essai, sans doublon ni horaire restant
sur le déploiement. La liaison du DGX avec Connect est restée disponible
pour renouveler les droits pendant l’absence du client.

## Piloter une commande depuis la conversation d’Operate

Le 29 décembre, le client Tauri de préproduction sur macOS a retrouvé le
compte GitHub après autorisation des lectures du trousseau. Un pilote de
recette a préparé l’import, la version 1 et l’ouverture de la fiche de
publication. L’approbation du plan, les questions et les confirmations ont
ensuite eu lieu dans la fenêtre native. Macro AI Fast a utilisé Qwen4 pour
la conversation. Le correctif `5c25914b9` a permis l’activation avec une
capacité annoncée de 262 144 jetons et un budget client de 200 000.

Le plan autorisait uniquement la commande exacte `echo 50 orders` et la
lecture du dossier privé de l’exécution. Le DGX n’avait besoin d’aucun
modèle métier pour ce flux. Les heures ci-dessous sont celles de Paris.

| Action dans le fil | Contrôle indépendant sur le DGX de recette |
| --- | --- |
| Refuser la première proposition, puis confirmer un lancement ponctuel | Aucun passage après le refus. Un seul départ manuel à 18 h 54 min 16 s, avec la sortie `50 orders`. |
| Programmer chaque jour à 8 h, puis décaler à 9 h sauf le dimanche | Une seule programmation, du lundi au samedi. |
| Suspendre puis reprendre le déploiement | Le serveur a conservé l’horaire sans démarrer de travail à la reprise. |
| Avancer l’échéance à 19 h 01 pour observer un départ réel | Un seul départ automatique, 1,567 s après l’échéance. Le rapport contient `50 orders`. |
| Effacer l’horaire et comparer les rapports | Deux passages réussis, aucun horaire ni travail actif, y compris après restauration du service initial. |

Le brouillon et les onze échanges ont été retrouvés après réouverture et
sélection de la tâche. Le brouillon était commun aux deux passages et
absent d’un autre déploiement. Le même binaire a relu le trousseau sans
nouvelle intervention. Le brouillon de contrôle a été effacé sans envoi.

**Limites de l’essai.** Le service utilisateur de recette a refusé le plan
car Bubblewrap ne pouvait pas créer son espace de noms. Le même binaire
a été lancé temporairement sous le compte de recette, avec la visibilité
de ce compte sur les fichiers. La commande a conservé son propre confinement.
Le service initial a été rétabli et son empreinte vérifiée. La
[recette sous systemd](#exécuter-une-commande-sous-systemd) ci-dessous
a ensuite confirmé que le lancement fonctionne avec les protections du service.
Lors de la première lecture, le modèle a daté le rapport du 28 au lieu du
29 décembre. Il a
corrigé la date en comparant les deux passages. Les horodatages du serveur
et ceux affichés par Operate concordaient dès la première lecture.

### Relire les sorties après restauration du service

L’ancien serveur de recette présentait les rapports des agents mais omettait
les sorties des commandes approuvées. Le contrôle en lecture seule a retrouvé
les deux sorties dans les exécutions d’origine. Après mise à jour du seul
serveur de recette, Operate a affiché `50 orders` dans le résumé et le détail
des deux passages. Les deux rapports planifiés des 28 et 29 décembre sont
restés lisibles. Aucun redémarrage de tâche n’a été nécessaire.

Le serveur comptait toujours huit déploiements, douze passages terminés et
aucun horaire. Les protections du service sont restées actives. Cette
vérification de lecture ne valide pas le lancement sous Bubblewrap.

### Vérifier les lectures de l’agent après reconnexion

Dans le fil existant, Qwen4 a d’abord repris une date erronée de l’historique
sans consulter les outils. Un compteur réservé à la recette a distingué la
consultation de la liste et les lectures réussies des deux passages, sans
journaliser le contenu des rapports.

Après correction, trois comparaisons dans la fenêtre native ont chacune
produit un appel à `list_runs` et deux appels à `read_report`, un par passage.
Deux demandes étaient formulées en langage courant et l’autre nommait
les outils. Les réponses ont situé les deux passages le 29 décembre et
indiqué `50 orders` et `partial=false` pour chacun. Le dernier essai a donné
18 h 54 min 16 s et 19 h 01 min 01 s à Paris, conformément au serveur.

Sur un autre déploiement avec un seul passage, le client a conservé le
brouillon et indiqué que les deux rapports ne pouvaient pas être vérifiés.
Aucune inférence n’a démarré. La dernière compilation signée a retrouvé la
session grâce à quatre lectures silencieuses du trousseau en 20 ms cumulées.
Après fermeture du client et du tunnel, le nombre de passages et d’horaires
était inchangé.

### Exécuter une commande sous systemd

Le 29 décembre 2026, sur Ubuntu 24.04 ARM64 avec systemd 255 et Bubblewrap
0.9.0, l’unité utilisateur de recette a bloqué la création d’un espace de
noms. Le processus du serveur était déjà dans un espace de noms utilisateur,
sous le profil AppArmor `unprivileged_userns`. Le même essai lancé dans une
session interactive réussissait. Ce dernier contrôle ne suffit donc pas.

Pour héberger un espace de recette, utiliser le gestionnaire système avec
`User=` et `Group=` fixés au compte non privilégié. Le
[service du paquet](../../dev/macro-server/package/macro-server@.service)
utilise déjà ce mode. Si l’espace de recette est dans le dossier personnel,
masquer ce dernier avec `ProtectHome=tmpfs` et n’exposer que la racine de
recette avec `BindPaths=` et `ReadWritePaths=`. Utiliser des chemins absolus
pour ce dossier et pour `HOME`. Conserver `ProtectSystem=strict`,
`PrivateTmp=yes` et `NoNewPrivileges=yes`, vider `CapabilityBoundingSet=`
et inclure `AF_NETLINK` dans les familles de sockets autorisées.

Avant la bascule, vérifier les empreintes, l’absence de tâche active, de
départ programmé et d’opération incertaine. Arrêter et désactiver l’unité
utilisateur avant d’activer l’unité système. Les deux ne doivent jamais
ouvrir simultanément le même espace. En cas d’échec, arrêter et désactiver
l’unité système avant de réactiver l’ancienne unité.

**Essai comparatif en VM jetable.** Avec le même profil Bubblewrap que sur
le serveur de recette, le [test de commande sans modèle](../../src-tauri/crates/macro-server/tests/deployment/perimeter.rs)
a reproduit `capability_unavailable` dans l’unité utilisateur. Sous le
gestionnaire système, le test a vérifié le refus sans approbation, le départ
après approbation exacte et la restitution de `50 orders` après redémarrage.
Les 64 tests unitaires de déploiement et 107 tests d’intégration ont réussi.
Quatre scénarios nécessitant des services MCP ou des fournisseurs de test
distincts sont restés désactivés.

**Essai du Mac vers le DGX de recette.** Le même binaire serveur a repris
l’espace existant, sans nouvelle association ni modification d’AppArmor.
Après confirmation dans le fil Operate, un seul lancement manuel de
`echo 50 orders` a été enregistré à 23 h 33 min 12 s, heure de Paris.
Le passage a duré 391 ms et s’est terminé avec le code 0. Après redémarrage
du service, Macro AI a appelé `list_runs`, puis `read_report` pour le dernier
passage et celui de 19 h 01. Les deux rapports contenaient `50 orders` avec
`partial=false`. Le nombre de passages terminés est passé de douze à treize
pour huit déploiements, sans doublon, horaire ni opération en attente.

## Préproduction locale de Macro `abb53ccb4`

Cette révision réunit Desktop, Connect et le serveur personnel avec Argentic
`fbe972910`. Le service de comptes `f0e248c02` répond derrière Nginx en HTTPS.
Les comptes et l’autorisation GitHub restent fictifs.

- **Accès au serveur.** Après un refus de livraison, Desktop vérifie les
  [droits publiés du poste](cahier-des-charges-connect.md#3-p0--expliquer-un-refus-sans-masquer-une-panne)
  si Connect le permet. Un retrait confirmé ferme les vues protégées.
  Un droit insuffisant laisse les lectures autorisées disponibles. Si la
  vérification échoue, elle ne remplace ni le code ni l’identifiant du refus
  initial. Une réponse perdue impose toujours de relire le reçu.
- **Desktop sur ARM64.** Les six parcours avec IPC Tauri et les deux tests
  Rust de référence passent. Avec le service de comptes et deux modèles
  locaux, Desktop retrouve les deux rapports après réouverture. Chaque
  lancement produit une seule exécution.
- **Distribution de test.** Sur Ubuntu 24.04 ARM64, les neuf scénarios sous
  KVM passent leurs 855 contrôles. La commande signée passe les 90 contrôles
  de Connect et quatre contrôles propres à l’installation. La clé est jetable.
- **Paquet x86-64 compilé depuis ARM64.** Une VM Ubuntu 24.04 entièrement
  émulée avec un noyau x86-64 a vérifié les trois signatures puis installé
  le paquet avec `dpkg`. Les 27 tests exécutés du service personnel ont
  réussi, dont celui de l’accord pour une commande exacte. Deux tests sont
  ignorés par défaut. La recette native des neuf scénarios et de la commande
  signée reste à rejouer sur x86-64 pour cette révision.

## Les dix étapes après la revue

La revue initiale portait sur Desktop `d4219eb90` et le serveur `156f1dac6`.

Reprendre le cas « Contrôle du catalogue » de la [revue du 25 décembre](revue-parcours-personnel.md).
Les essais d’interface emploient des données fictives. Les preuves obtenues avec
le service installé et les modèles locaux sont décrites séparément ci-dessous.

| Étape | Comportement vérifié | Limite ou prochain contrôle |
| --- | --- | --- |
| 1 · Installer | La [commande de distribution](installation.md#préparer-une-distribution) vérifie l’installateur, le manifeste signé et le paquet de la bonne architecture. | La signature et l’adresse HTTPS de recette ne sont pas celles d’une distribution publique. |
| 2 · Associer | Le terminal indique où coller le lien. Desktop invite à comparer le nom et l’empreinte de l’offre, puis affiche sa date d’expiration. | Vérifier le refus et la reprise avec un vrai compte et deux réseaux. |
| 3 · Choisir un modèle | [Les réglages](providers-setup.md#dans-desktop) guident vers le modèle par défaut et signalent que l’enregistrement ne teste pas le fournisseur. Les outils MCP restent facultatifs. | Un appel peut être payant. Le libellé « Configuré » ne garantit pas la disponibilité du modèle. |
| 4 · Déployer | **Enregistrer et déployer** ouvre la version effectivement enregistrée. La revue présente entrées, modèles, accès et modifications connues. Une commande garde son accord distinct. | Les anciennes valeurs absentes du plan restent indiquées comme indisponibles. |
| 5 · Retrouver la tâche | **Voir dans Operate** ouvre le déploiement du reçu même si un filtre le masque. **Retour à ma liste** conserve la recherche. Aucun travail ne part. | Une perte des droits ou un changement de session invalide la sélection. Un homonyme ne remplace jamais la cible. |
| 6 · Lancer et répondre | Avant chaque nouveau lancement manuel ou création d’horaire, Operate résume les effets, les frais possibles et la fréquence. Annuler n’envoie rien. La question et la réponse sont accessibles au centre. | L’accord quotidien couvre les passages suivants. Après une coupure, relire le reçu ne crée pas un deuxième départ. |
| 7 · Lire le rapport | Le panneau distingue l’heure de début de la synchronisation, la version exécutée de la version actuelle et le rapport de ses fils. | Une ancienne instance peut omettre certains champs. La consommation indisponible ne vaut pas zéro. |
| 8 · Programmer | Le dernier résultat, le dernier départ manqué et le prochain départ sont séparés. Une suspension conserve l’heure. Une échéance passée ou incertaine reste à vérifier. | Si l’incident ne désigne pas la connexion, la fiche renvoie aux réglages de Connect sans choisir de service à la place du propriétaire. |
| 9 · Modifier ou retirer | La suspension, la suppression d’horaire et le retrait d’autorisation ont des effets distincts. Le retrait bloque les nouveaux départs dès réception. | Les travaux déjà admis se poursuivent. Le retrait conserve le déploiement et l’historique. |
| 10 · Changer de poste | La déconnexion prévient de la perte de la clé locale et propose d’autoriser un autre poste avant de continuer. | La liste locale ne permet pas de recenser tous les postes. La [reprise sans autre appareil](desktop-session.md#reprendre-la-main-sans-autre-appareil) requiert les droits d’administration et interrompt les travaux. |

## Ce que chaque essai établit

- **Desktop.** Les 105 fichiers de tests ciblés passent, y compris le libellé
  français signalé dans la revue. Les vérifications TypeScript, la compilation
  de production et l’audit des six langues passent. Sous WebKitGTK, l’ouverture
  depuis Architect conserve la recherche active. Le rapport et le déploiement
  suspendu restent lisibles à 200 % de zoom sans débordement horizontal du panneau.
- **Échanges natifs.** Les [six scénarios avec IPC Tauri](desktop-session.md#recette-linux-avec-ipc-natif)
  passent sur ARM64. Après perte de la confirmation de publication, le banc
  retrouve le bon déploiement malgré le filtre, sans nouvelle confirmation sur
  l’instance ni lancement implicite. Une fenêtre de test reçoit les invocations
  natives. Le parcours React est exercé séparément.
- **Inférence locale.** Avec [Macro Connect local](desktop-session.md#essai-distinct-avec-macro-connect-local)
  et le serveur Rust, le lecteur d’Operate retrouve le rapport complet du modèle
  par défaut et celui du modèle explicitement choisi. Chaque lancement rejoué
  correspond à une seule exécution. Les deux services utilisent LFM3-Omni-2B en
  Q4_K_M et Q8_0. Le compte est fictif et aucun fournisseur payant n’est contacté.
- **Autonomie.** Le [test de sept échéances](../../dev/macro-server/providers-live/README.md#résultat-attendu-et-portée)
  avance l’horloge et simule le renouvellement des droits. Après réouverture,
  les deux lancements manuels et les sept passages quotidiens donnent neuf
  résultats distincts avec ces mêmes modèles locaux. Ce test n’atteste pas
  sept jours de disponibilité du relais.
- **Renouvellement des droits.** Dans un [essai distinct avec Connect local](../../src-tauri/crates/macro-server/src/connect/https/tests/renewal.rs),
  trois semaines simulées produisent 20 rapports pour 20 échéances. Une panne
  de la source de statut empêche le départ dès que les droits ont 24 heures.
  Le retour du service ne réactive ni un compte inactif ni un mandat retiré.
  La source de statut et le fournisseur sont simulés.
- **Connexions MCP.** Si un renouvellement survenait entre la lecture du numéro
  de génération et l’accès au coffre, le serveur pouvait demander à tort de se
  reconnecter. La lecture se fait désormais en une seule opération. Sur ARM64,
  les 21 tests locaux du coffre et des comptes MCP ont réussi. Deux tests ont
  été rejoués 20 fois chacun. [Deux tâches simultanées](../../src-tauri/crates/macro-server/src/connections/mcp/account/tests.rs)
  ont partagé un seul renouvellement à chaque essai. La [lecture du coffre](../../src-tauri/crates/macro-server/src/connections/tests.rs)
  a renvoyé la nouvelle génération, puis refusé l’accès après révocation.
  Les trois essais locaux avec un serveur MCP de référence et une autorité
  OAuth indépendante ont aussi réussi. Le [retrait d’une connexion](mcp.md)
  reste prioritaire.
- **Linux.** Sur [Ubuntu 24.04](installation.md#distribution-de-recette-du-26-décembre-2026),
  les paquets natifs ARM64 et x86-64 ont chacun passé les 855 contrôles des
  neuf scénarios sous KVM. Sur chaque architecture, une VM vierge a ensuite
  exécuté la commande d’installation issue du même manifeste signé. Ses
  94 contrôles ont réussi. Ils reprennent les 90 contrôles de Connect et en
  ajoutent quatre. La [recette de Desktop avec IPC](desktop-session.md#recette-linux-avec-ipc-natif)
  a également été réalisée sur les deux architectures lors de cette campagne.

Les 647 tests exécutés par défaut pour `macro-engine` et `macro-server`
ont réussi sur ARM64. Les trois tests de `space_service` ont un répertoire
`/run` isolé car ils exigent l’absence d’un service hôte. Les 20 tests
ignorés par défaut comprennent des processus auxiliaires lancés par les bancs
et des essais à activer explicitement. Les résultats des bancs ci-dessus
sont comptés séparément. Aucun fournisseur public n’a été sollicité.

## Avant une ouverture autonome

1. **P0.** Fixer la clé et sa rotation, le canal de publication, l’adresse
   HTTPS par version, le relais et la durée de conservation. Relire les licences.
2. **P0.** Déployer la [préproduction dédiée](../../services/macro-connect/ops/preproduction.md)
   et qualifier le renouvellement des droits au-delà de 24 heures réelles
   avec Desktop fermé. Distinguer une panne d’une révocation et vérifier la
   suppression d’un compte de recette.
3. **P0.** Rejouer [l’essai sans assistance](revue-parcours-personnel.md#essai-décisif-avant-le-libre-service)
   avec un compte réel sur deux réseaux. Vérifier la commande, le passage par
   Operate et l’unicité des départs après coupure.
4. **P1.** Valider le changement de poste, la récupération du dernier accès et les
   demandes en attente. Le [cadrage Connect](cahier-des-charges-connect.md#arbitrages-à-rendre)
   détaille les choix de transport et de notification.
