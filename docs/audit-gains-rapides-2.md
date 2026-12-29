# Macro · Deuxième audit des gains rapides

29 décembre 2026 · Révision `7e8e4dc0b` · Comparaison avec `a87b1fcad`

## Suivi des corrections

**Les 67 fiches sont corrigées** dans le code à la révision `58806179b`. Les vérifications locales et leurs limites sont détaillées pour chaque lot. Les constats, les priorités et les références de lignes de l’audit initial décrivent la révision `7e8e4dc0b`.

### Deuxième lot · 26 fiches S et 3 fiches M

| Fiches | Changements | Commit |
| --- | --- | --- |
| 01, 02, 06, 10, 54 | Fusion des appels d’outil, arrêt en cours d’admission, résultat des transferts Pilot, suppression de fils et navigation depuis une alerte | `910a350dc` |
| 11, 18, 19, 20 | Archivage confirmé, annulation du centrage périmé, lecture pendant la génération et clés stables de la liste virtuelle | `e02836701` |
| 04, 23, 24 | Suppression ciblée des profils de dictée, arrêt spontané et reprise de la seule lecture après création | `81c26c61f` |
| 03, 12, 26, 31, 32 | Conflits Architect, dossier de lancement vérifié, consentement, nouvelle tentative de sauvegarde et inspection des liaisons dépliées | `e06c16d5c` |
| 33, 36, 37 | Statut des tâches terminées, arrêt du premier chargement et maintien de l’onglet après un refus de fermeture | `0fbffbc11` |
| 38, 39, 45 | Résultat du catalogue des modèles, découverte MCP et dernière valeur confirmée du nombre de tours | `c0d26c9ce` |
| 55 | Fermeture et nouvelle tentative après un échec de chargement des réglages, de la visionneuse ou du dialogue de lancement | `c63327531` |
| 61 | Fermeture contrôlée après un échec d’ouverture de SQLite antérieur à toute récupération du moteur | `69831ecd6` |
| 05, 56, 57, 60 | Consentement avant arrêt des exécutions, conservation du paquet, canal confirmé et distinction des installations en cours ou non confirmées | `58806179b` |

#### Vérifications du deuxième lot

- Les **36 reproductions Bun** des deux lots passent sur une copie de la révision corrigée. Les scénarios 02, 19, 55, 57 et 58 utilisent désormais le marqueur d’arrêt relu après admission, le saut volontaire, le nouveau chargeur, la publication du canal et le résultat structuré d’installation. Les assertions sont conservées.
- **1 607 tests Bun** passent dans les **72 fichiers** sélectionnés. Les deux scénarios d’historique portable désactivés par défaut ont aussi réussi séparément avec des bases synthétiques. Le contrôle complémentaire de normalisation vérifie les huit requêtes produites par les sérialiseurs Rust.
- **58 tests Rust ciblés**, **5 tests natifs d’historique portable** et **2 tests de conformité du moteur Argentic** passent. Les essais de transport utilisent un serveur simulé en boucle locale.
- Le typage de l’application et du pont Copilot, ESLint, le formatage Rust, les traductions des six langues, les frontières d’architecture, les versions, les contrats générés de configuration et d’IPC et la compilation de production de l’interface ont réussi.

Les contrôles ont utilisé macOS, des composants React en environnement de test, des données synthétiques et des doublures. La détection du processus d’installation et son test ont passé une vérification de compilation isolée pour Windows x64. La session Windows, le programme d’installation et la boîte de dialogue native de confirmation n’ont pas été exercés en conditions réelles. Aucune application interactive, aucun microphone physique et aucun fournisseur distant n’ont été sollicités.

### Premier lot · 38 fiches XS

| Fiches XS | Changements | Commit |
| --- | --- | --- |
| 07, 09, 40, 41, 42, 43, 47 | Sélection des modèles, arrêt de Pilot, reprise dans Connect, catalogues MCP, formulaires et compétences | `4d07b19b7` |
| 08, 25, 27, 28, 29, 30, 34, 35 | Édition de projets, lancement, rappels, export, recherche, réponses structurées et sélection dans l’aperçu | `a8a967374` |
| 13, 14, 15, 16, 17, 21 | File d’envoi, brouillons, collage d’images, copie de code et mesure du contexte après résumé | `0fb7a1af0` |
| 22, 44, 62, 63 | Erreurs du flux ChatGPT, conformité des compétences et statut Git sous WSL | `31f004455` |
| 46, 48, 49, 50, 51, 52, 53, 58, 59 | Thèmes, recherche dans le terminal, panneaux, raccourcis, notifications et erreurs de mise à jour | `6679c36b9` |
| 64, 65 | Sélection des tests après suppression et vérification de la destination des tags | `11fd28d0b` |
| 66, 67 | Configuration d’Argentic au premier lancement et compilation du binaire auxiliaire avant les tests Rust | `05238664a` |

#### Vérifications du premier lot

- Les **20 reproductions Bun** du lot XS passent. Pour la fiche 27, le scénario fournit désormais l’instant initial à la fonction de lecture du formulaire. Pour la fiche 42, il utilise la commande de reprise distincte du retour aux messages récents. Les résultats attendus sont inchangés. Des tests React vérifient également les clics dans les deux interfaces.
- Les **88 fichiers de tests Bun** concernés totalisent **1 974 réussites** dans le profil courant. Les deux scénarios d’historique portable désactivés par défaut ont réussi séparément sur données synthétiques. Le test de normalisation reproduit les citations d’une ancienne version et simule la relecture des images à partir des données produites par le moteur natif (`dc7db5500`).
- **47 tests Rust ciblés** ont réussi, dont les tests du parseur WSL et de Git sur un dépôt temporaire. Sur une copie sans binaire auxiliaire, la séquence du guide a produit le binaire que Cargo a repris à l’identique.
- Le typage, ESLint, le formatage Rust, les traductions des six langues, les frontières d’architecture, les versions, les workflows et la compilation de production de l’interface ont été vérifiés.

Les contrôles ont utilisé des composants React en environnement de test et des services simulés. Aucune session interactive de Macro, de Windows ou de WSL n’a été ouverte pour ce lot. Le microphone est resté désactivé. Aucun appel à un fournisseur, envoi Git ou programme d’installation réel n’a été déclenché.

## Priorités de l’audit initial

**67 points retenus après recoupement des 40 revues Astra.** Les 12 premiers méritent une attention prioritaire, car ils peuvent déclencher une action imprévue, altérer l’état enregistré ou laisser une opération sans issue claire.

**Premier lot recommandé** — Commencer par les fiches **07, 08 et 09**. Trois corrections locales protègent respectivement le modèle sélectionné, le travail d’édition et l’arrêt de Pilot. En parallèle, traiter **01 et 02** pour éviter qu’un outil soit proposé deux fois à l’exécution ou qu’un message parte malgré une demande d’arrêt.

## Comment lire les résultats

- **40 reproductions ciblées** réparties entre 36 scénarios Bun dans une copie isolée, deux essais de fonctions Rust, une comparaison de commandes Git et un essai du sélecteur de tests. Une reproduction porte sur le mécanisme indiqué. Elle ne démontre ni sa fréquence en production ni tous ses effets en aval.
- **27 constats par lecture du code**. Pour chacun, le rapport précise le scénario à tester et le résultat attendu. Le comportement complet reste à vérifier dans l’application.
- **38 corrections XS** sont locales avec un test ciblé. **26 corrections S** coordonnent plusieurs états ou composants. **3 corrections M** demandent une validation native plus large. L’effort est estimé indépendamment de la gravité.
- **23 gains rapides déjà reproduits** — 07, 08, 09, 13, 14, 16, 17, 21, 25, 27, 29, 35, 42, 43, 48, 49, 51, 52, 53, 58, 62, 63 et 64.

## Ce qui a changé depuis le premier audit

La fiche **48** est une régression démontrée en exécutant les deux versions de la recherche sur le même terminal avec la même chaîne. La fiche **26** nécessite le nouveau bouton de reprise du catalogue partiel. La fiche **49** apparaît lorsque le nouveau plafond temporaire de largeur est actif. Les fiches **27 et 42** décrivent des cas limites du préremplissage et de la reprise ajoutés lors des [75 premières corrections](audit-gains-rapides.md).

Les mêmes symptômes ont été retrouvés dans la révision initiale pour les fiches **02, 06, 07, 09, 10, 13, 21, 23, 35, 36, 39, 42, 43, 45 et 56**. Pour la fiche 42, la perte d’ancre existait déjà. Le nouveau libellé « Réessayer » promet désormais de répéter la lecture. Les autres fiches ne présument pas de la date d’apparition du problème.

## Vérifications et limites

Sur 28 fichiers de tests existants exécutés séparément avec Bun, **874 tests ont réussi, aucun n’a échoué et deux ont été ignorés**. Les deux scénarios d’historique portable nécessitent des données de référence dédiées. Les essais supplémentaires ont été conduits à part, avec des données synthétiques, des transports simulés, des promesses différées et, selon le cas, des composants React ou des fonctions Rust isolées. Les 36 scénarios Bun ajoutés pour l’audit ont chacun échoué sur une assertion du comportement attendu après correction. Ces essais temporaires sont distincts de la suite du dépôt.

L’audit n’a utilisé ni microphone physique ni pilotage du bureau. Il n’a déclenché aucun transfert réel, appel fournisseur, envoi Git ou programme d’installation. Les essais Git reposent sur un dépôt local jetable. Le comportement complet sous WSL et Windows reste à vérifier sur ces systèmes. Les liens et les numéros de ligne désignent le code audité.

## À traiter en premier

### 01 · Un appel d’outil devient deux appels

**S · Reproduit en Rust isolé** · [stream.rs L1350](../src-tauri/src/ai/chatgpt/stream.rs#L1350) · [stream.rs L1480](../src-tauri/src/ai/chatgpt/stream.rs#L1480) · [toolCallingLoop.ts L265](../src/services/ai/toolCallingLoop.ts#L265)

Envoyer `response.function_call_arguments.done` avec le nom de l’outil et `item_id=fc_1`, puis `response.output_item.done` et `response.completed` avec `id=fc_1`, `call_id=call_1` et les mêmes arguments. Les fonctions Rust de fusion renvoient deux appels. La garde TypeScript ne bloque que les identifiants identiques. Réconcilier les deux identifiants avant publication et vérifier qu’un unique appel sort du flux. Aucun outil réel n’a été exécuté.

### 02 · Un message part après l’arrêt

**S · Reproduit avec Bun** · [useChatStore.ts L9204](../src/stores/useChatStore.ts#L9204) · [chatQueuedSubmissionRuntime.ts L139](../src/stores/chat/chatQueuedSubmissionRuntime.ts#L139) · [chatQueuedSubmissionRuntime.ts L319](../src/stores/chat/chatQueuedSubmissionRuntime.ts#L319)

Retarder l’admission du premier message en file. L’arrêt ne voit encore aucune entrée et la décision de suspendre l’envoi a déjà été prise. Après libération de l’admission, le service d’envoi simulé est appelé. Relire le marqueur d’arrêt après la persistance, avant de traiter la file. Vérifier zéro envoi jusqu’à la reprise explicite.

### 03 · Un conflit résolu réapparaît dans Architect

**S · Reproduit avec Bun** · [useAgsdlStore.ts L197](../src/stores/useAgsdlStore.ts#L197) · [useAgsdlStore.ts L516](../src/stores/useAgsdlStore.ts#L516)

La validation démarre une relecture de la révision 6. Une seconde lecture permet de résoudre le conflit et d’enregistrer la révision 7. La réponse tardive remet la révision 6 en conflit. Invalider les lectures dépassées à la résolution et vérifier que la révision 7 reste courante, sans alerte.

### 04 · Une suppression de profil peut écraser une autre modification

**S · Lecture du code** · [speech.rs L408](../src-tauri/src/commands/speech.rs#L408) · [speech.rs L89](../src-tauri/src/commands/speech.rs#L89)

Supprimer le service de dictée A puis modifier B pendant l’accès au trousseau. La suppression remplace tout le registre issu de l’ancienne lecture avec un ETag plus récent. Appliquer une modification ciblée ou conserver la version lue avec les données. Tester ces opérations avec une barrière et vérifier que B garde sa modification.

### 05 · Le redémarrage pour mise à jour peut ignorer une exécution active

**M · Lecture du code** · [UpdateModal.tsx L21](../src/components/updates/UpdateModal.tsx#L21) · [useWindowRestoration.ts L84](../src/hooks/useWindowRestoration.ts#L84) · [restartSafety.ts L126](../src/services/restartSafety.ts#L126)

Lancer une exécution native sans chat actif. Les deux contrôles de la modale omettent les identifiants natifs que la fermeture ordinaire demande au moteur. Réutiliser la vérification et la préparation natives avant l’installation. Tester avec le vrai sélecteur, une exécution simulée, puis une annulation sans redémarrage.

### 06 · Pilot annonce un échec après un transfert réussi

**S · Reproduit avec Bun** · [runtime.ts L136](../src/services/macroPilot/runtime.ts#L136) · [runtime.ts L133](../src/services/macroPilot/runtime.ts#L133)

Le transport confirme la destination, puis la relecture des conversations échoue. L’appelant reçoit l’erreur de lecture et peut relancer un transfert déjà effectué. Rendre le résultat du transfert indépendamment de la synchronisation. Tester le succès et les résultats métier avec une lecture en erreur, sans second envoi.

### 07 · « Tout activer » remplace le modèle choisi

**XS · Reproduit avec Bun** · [useProviderStore.ts L1982](../src/stores/useProviderStore.ts#L1982) · [ModelsSettings.tsx L295](../src/components/settings/views/ai/ModelsSettings.tsx#L295)

Désactiver A, sélectionner B puis réactiver tous les modèles sans filtre. Le sélecteur revient à A. Conserver le modèle choisi s’il reste actif à la fin de l’écriture. Tester également une sélection de B pendant une écriture différée.

### 08 · Une ancienne lecture bloque l’édition d’un projet

**XS · Reproduit avec Bun** · [useAgsdlStore.ts L427](../src/stores/useAgsdlStore.ts#L427) · [useAgsdlStore.ts L428](../src/stores/useAgsdlStore.ts#L428)

Lire un fichier à la révision 5, en sauvegarder un autre à la révision 6 puis rejeter la première lecture avec `stale_revision`. L’éditeur signale un conflit avec sa propre révision 6. Vérifier la révision et l’identité de session avant de traiter l’erreur, comme pour une lecture réussie.

### 09 · Pilot se remet à écouter après l’arrêt

**XS · Reproduit avec Bun** · [runtime.ts L97](../src/services/macroPilot/runtime.ts#L97) · [runtime.ts L94](../src/services/macroPilot/runtime.ts#L94)

Retarder la mise à jour des métadonnées après réconciliation, appeler l’arrêt puis libérer la lecture. Le récepteur démarre après l’interruption. Vérifier le signal d’annulation et l’envoi en cours juste avant la réception. Le test doit observer zéro démarrage après l’arrêt.

### 10 · Un fil supprimé revient dans la liste

**S · Reproduit avec Bun** · [useChatStore.ts L8527](../src/stores/useChatStore.ts#L8527) · [useChatStore.ts L8533](../src/stores/useChatStore.ts#L8533)

Suspendre la lecture des métadonnées après celle de la liste, supprimer un fil puis résoudre la requête. Le fil réapparaît dans le client à partir de l’ancien instantané, sans nouvelle écriture dans la base. Invalider cette lecture ou filtrer les suppressions confirmées. Vérifier la liste après les deux ordres de résolution.

### 11 · L’état d’archivage diverge après une écriture réussie

**S · Reproduit avec Bun** · [ConversationArchive.tsx L880](../src/components/chat/ConversationArchive.tsx#L880) · [ConversationArchive.tsx L932](../src/components/chat/ConversationArchive.tsx#L932) · [conversation_management.rs L133](../src-tauri/src/db/conversation_management.rs#L133)

Faire réussir l’archivage natif puis échouer la relecture. Le cache revient à son état précédent alors que SQLite n’importe l’ancienne préférence qu’une fois. Séparer écriture et synchronisation. Vérifier que l’état confirmé reste visible et que seul le rafraîchissement est proposé, y compris au désarchivage.

### 12 · Le dossier automatique peut changer après la vérification

**S · Lecture du code** · [agsdl_execution.rs L154](../src-tauri/src/commands/agsdl_execution.rs#L154) · [agsdl_execution.rs L221](../src-tauri/src/commands/agsdl_execution.rs#L221) · [start.rs L106](../src-tauri/src/architect_launch/start.rs#L106)

Préparer le lancement avec une racine A puis modifier la préférence vers B avant validation. Le moteur relit la racine sans la comparer au récapitulatif. Lier la racine attendue à la demande et exiger une nouvelle vérification en cas d’écart. Tester qu’aucune exécution n’est admise silencieusement dans B.

## Chat, recherche et dictée

### 13 · Un message retiré reste visible dans la file

**XS · Reproduit avec Bun** · [chatQueuedSubmissionRuntime.ts L129](../src/stores/chat/chatQueuedSubmissionRuntime.ts#L129) · [chatQueuedSubmissionRuntime.ts L132](../src/stores/chat/chatQueuedSubmissionRuntime.ts#L132)

Faire échouer l’accusé de réception natif après une suppression locale réussie. Le stockage est vide, mais l’aperçu conserve la ligne. Republier l’état issu de l’écriture même en cas d’erreur d’accusé. Vérifier que la ligne et le compteur disparaissent immédiatement.

### 14 · Un brouillon effacé peut revenir

**XS · Reproduit avec Bun** · [useChatStore.ts L8645](../src/stores/useChatStore.ts#L8645) · [useChatStore.ts L8655](../src/stores/useChatStore.ts#L8655)

Enregistrer du texte, vider le champ et provoquer un échec ponctuel du stockage. Une seconde sauvegarde vide ne fait rien, car la clé a déjà disparu de la mémoire. Conserver la suppression à réessayer et vérifier une restauration vide après la seconde tentative.

### 15 · Un second collage d’image échoue sans explication

**XS · Lecture du code** · [ChatZone.tsx L2135](../src/components/chat/ChatZone.tsx#L2135) · [ChatZone.tsx L2276](../src/components/chat/ChatZone.tsx#L2276)

Pendant le décodage d’une image, le gestionnaire retourne avant d’identifier le collage suivant. Détecter les images et afficher l’avertissement déjà utilisé pour le dépôt de fichiers. Vérifier deux collages rapprochés et le maintien du collage de texte ordinaire.

### 16 · Le code cité est modifié avant la copie

**XS · Reproduit avec Bun** · [MarkdownRichContent.tsx L195](../src/components/chat/MarkdownRichContent.tsx#L195)

Dans une citation Markdown, entourer la ligne `> \(x\)` de lignes `> ~~~`. La normalisation donne `> $x$`. Reconnaître les délimiteurs après les préfixes de citation. Comparer le texte original, le rendu et le contenu copié, en conservant les conversions mathématiques hors code.

### 17 · « Copié » reste affiché pour un bloc modifié

**XS · Reproduit avec Bun** · [MarkdownRichContent.tsx L374](../src/components/chat/MarkdownRichContent.tsx#L374)

Copier un bloc pendant sa génération, puis ajouter un fragment avant les deux secondes de confirmation. Le bouton conserve sa confirmation pour un texte qui n’est plus celui du presse-papiers. Associer la confirmation au contenu copié et tester un fragment reçu avant et après la résolution de la copie.

### 18 · Un ancien résultat de recherche reprend le focus

**S · Reproduit avec Bun** · [ConversationArchive.tsx L701](../src/components/chat/ConversationArchive.tsx#L701) · [ChatZone.tsx L2924](../src/components/chat/ChatZone.tsx#L2924)

Sélectionner un résultat lent, puis vider la recherche. Après résolution, le composant demande encore le centrage de l’ancien message. Invalider l’activation lors du changement de requête et avant chaque rappel différé. Attendre la fin du chargement et vérifier l’absence de déplacement.

### 19 · La génération peut ramener la lecture en bas du fil

**S · Reproduit avec Bun** · [ChatZone.tsx L2931](../src/components/chat/ChatZone.tsx#L2931) · [useScrollMagnet.ts L212](../src/hooks/useScrollMagnet.ts#L212)

Centrer un ancien résultat pendant une réponse en cours. Le centrage annule le saut initial mais laisse actif le suivi automatique du dernier message. Dans l’essai du hook, la position passe de 180 à 1 000 après le fragment suivant. Détacher ce suivi lors d’un saut volontaire. Tester avec le véritable mécanisme de défilement et un fragment supplémentaire.

### 20 · Un rendu sans changement reparcourt l’historique

**S · Reproduit avec Bun** · [useVirtualList.ts L82](../src/hooks/useVirtualList.ts#L82) · [ChatZone.tsx L1922](../src/components/chat/ChatZone.tsx#L1922)

Avec le virtualiseur réel, le second rendu des mêmes 10 000 lignes lit 10 033 fois leur identifiant pour 11 lignes montées. Stabiliser l’extracteur de clés et son adaptateur. Vérifier que le travail reste borné à liste inchangée et que les insertions conservent les bonnes hauteurs.

### 21 · Le diagnostic ignore les outils récents après résumé

**XS · Reproduit avec Bun** · [contextCompaction.ts L2026](../src/services/contextCompaction.ts#L2026) · [contextCompaction.ts L1908](../src/services/contextCompaction.ts#L1908)

Un résumé suivi d’un nouveau bloc `tool_context` sans éléments fournisseur donne zéro jeton masqué. Ignorer uniquement le résumé lors du décompte. Vérifier que l’ancien contenu reste exclu et qu’un bloc récent dépassant 20 % du budget déclenche le seuil associé.

### 22 · Une erreur fournisseur devient une fin de réponse ambiguë

**XS · Lecture du code** · [stream.rs L689](../src-tauri/src/ai/chatgpt/stream.rs#L689) · [stream.rs L204](../src-tauri/src/ai/chatgpt/stream.rs#L204)

Dans le flux ChatGPT, un événement de type `error` suivi de `[DONE]` échappe à la branche `response.failed`. Le flux incomplet aboutit à `ai:done`. Propager le diagnostic racine et tester que cette suite émet une seule erreur, sans succès apparent.

### 23 · La dictée reste active après un arrêt spontané

**S · Reproduit avec Bun** · [microphoneRecorder.ts L152](../src/services/speech/microphoneRecorder.ts#L152) · [microphoneRecorder.ts L192](../src/services/speech/microphoneRecorder.ts#L192)

Un enregistreur simulé émet son propre événement d’arrêt. La piste est libérée, mais le rappel de fin automatique ne s’exécute pas et le nettoyage supprime la promesse. Signaler l’arrêt avant le nettoyage et vérifier qu’un seul résultat audio est livré, sans double arrêt.

### 24 · Une nouvelle tentative crée deux services de dictée

**S · Lecture du code** · [useSpeechToTextStore.ts L151](../src/stores/useSpeechToTextStore.ts#L151) · [SpeechProviderEditor.tsx L65](../src/components/settings/views/ai/SpeechProviderEditor.tsx#L65) · [speech.rs L174](../src-tauri/src/commands/speech.rs#L174)

La création attribue un nouvel identifiant à chaque appel. Si le rechargement du catalogue échoue juste après, l’éditeur affiche un échec d’enregistrement. Conserver le profil créé, fermer le formulaire et proposer uniquement une relecture. Vérifier un seul appel de création.

## Architect et Operate

### 25 · Le retour à une archive indisponible ne propose plus de reprise

**XS · Reproduit avec Bun** · [ArchitectLaunchDialog.tsx L417](../src/components/operate/ArchitectLaunchDialog.tsx#L417) · [ArchitectLaunchDialog.tsx L143](../src/components/operate/ArchitectLaunchDialog.tsx#L143)

Sélectionner A dont la seule archive manque, puis B et de nouveau A. La seconde visite perd le numéro de version, l’alerte et le bouton de reprise. Garder la référence indisponible si aucune autre version ne convient. Vérifier la réouverture puis la restauration de l’archive.

### 26 · Le consentement devient vide après une erreur de catalogue

**S · Reproduit avec Bun** · [ArchitectLaunchDialog.tsx L173](../src/components/operate/ArchitectLaunchDialog.tsx#L173) · [ArchitectLaunchDialog.tsx L396](../src/components/operate/ArchitectLaunchDialog.tsx#L396) · [ArchitectLaunchDialog.tsx L476](../src/components/operate/ArchitectLaunchDialog.tsx#L476)

Avec un catalogue partiel, cliquer sur « Réessayer » puis « Continuer » avant la réponse. Si la relecture échoue, l’écran garde son titre et ses boutons, sans permissions ni erreur. Sortir du consentement lorsque la sélection devient invalide. Vérifier que l’erreur et la reprise redeviennent accessibles.

### 27 · Un rappel inchangé peut perdre une heure

**XS · Reproduit avec Bun** · [OperateSnooze.tsx L107](../src/components/operate/OperateSnooze.tsx#L107) · [operateColumnModel.ts L124](../src/components/operate/operateColumnModel.ts#L124)

À Paris le 25 octobre 2026, reporter de 02 h 15 en heure d’été à 02 h 15 en heure d’hiver. La conversion aller-retour du formulaire recrée la première occurrence, déjà passée. Réutiliser l’instant initial tant que les champs restent identiques. Vérifier l’instant UTC, y compris les secondes.

### 28 · Un report rapide peut être périmé au clic

**XS · Lecture du code** · [OperateSnooze.tsx L48](../src/components/operate/OperateSnooze.tsx#L48) · [operate_inbox.rs L166](../src-tauri/src/db/operate_inbox.rs#L166)

Ouvrir à 10 h le menu pour une échéance à 10 h 36. À 10 h 07, le choix « 30 minutes avant » transmet encore 10 h 06, que le moteur refuse. Vérifier les échéances au clic et retirer les options expirées. Simuler un menu laissé ouvert sans envoi d’heure passée.

### 29 · L’export annonce le mauvais fichier

**XS · Reproduit avec Bun** · [ArchitectExportDialog.tsx L70](../src/components/architect/ArchitectExportDialog.tsx#L70) · [ArchitectExportDialog.tsx L56](../src/components/architect/ArchitectExportDialog.tsx#L56)

Renommer l’archive proposée en `Livraison.agsdl`. La commande reçoit le bon chemin mais la notification cite encore le nom initial. Afficher le nom de la destination effectivement choisie et tester des chemins Unix et Windows.

### 30 · La bibliothèque peut annoncer à tort une recherche vide

**XS · Lecture du code** · [ArchitectLibraryNavigator.tsx L73](../src/components/architect/ArchitectLibraryNavigator.tsx#L73) · [ArchitectLibraryNavigator.tsx L207](../src/components/architect/ArchitectLibraryNavigator.tsx#L207) · [architectLibraryNavigatorModel.ts L22](../src/components/architect/architectLibraryNavigatorModel.ts#L22)

Faire échouer la lecture d’un projet puis chercher un système dont le nom diffère de celui du projet. Le filtrage masque aussi la commande de reprise. Conserver les erreurs dans la recherche et réserver le message « Aucun résultat » à un catalogue complet. Tester une reprise réussie.

### 31 · « Réessayer » est désactivé après un échec de sauvegarde

**S · Lecture du code** · [AgsdlEditor.tsx L469](../src/components/agsdl/AgsdlEditor.tsx#L469) · [ComponentDetails030.tsx L114](../src/components/agsdl/ComponentDetails030.tsx#L114)

Dans un projet multifichier, l’édition locale rend le document modifié, ce qui retire le droit d’édition avant la seconde tentative. Permettre de sauvegarder les modifications déjà appliquées si la révision correspond encore. Tester deux écritures et une seule application des changements.

### 32 · Une liaison dépliée n’ouvre pas son inspecteur

**S · Lecture du code** · [compositionExpansion.ts L113](../src/services/agsdl/compositionExpansion.ts#L113) · [WorkflowGraph.tsx L339](../src/components/agsdl/WorkflowGraph.tsx#L339) · [AgsdlEditor.tsx L155](../src/components/agsdl/AgsdlEditor.tsx#L155)

Déplier une composition et ouvrir une liaison interne. Le graphe transmet un identifiant synthétique contenant `#edge/` que la liste d’origine ne contient pas. Conserver la correspondance avec la liaison source. Vérifier la sélection et les deux extrémités dans un graphe déplié.

### 33 · La recherche classe une tâche terminée parmi les actives

**S · Lecture du code** · [operateInboxModel.ts L285](../src/services/operateInboxModel.ts#L285) · [OperateNavigator.tsx L80](../src/components/operate/OperateNavigator.tsx#L80) · [OperateNavigator.tsx L103](../src/components/operate/OperateNavigator.tsx#L103)

Chercher le nom d’un agent masqué en erreur dans une exécution terminée non lue. Son alerte est conservée mais son exécution disparaît de la liste utilisée pour déterminer le statut. Transporter le statut de la source avec l’alerte. Vérifier les filtres « Terminées » et « En cours ».

### 34 · La conversation masque le format de réponse demandé

**XS · Lecture du code** · [HumanRequests030.tsx L178](../src/components/agsdl/HumanRequests030.tsx#L178) · [HumanRequests030.tsx L231](../src/components/agsdl/HumanRequests030.tsx#L231) · [HumanRequests030.tsx L290](../src/components/agsdl/HumanRequests030.tsx#L290)

Une question avec contrat JSON affiche son schéma dans la fiche détaillée. Dans la conversation, le champ transmet le texte brut sans présenter le contrat. Rendre le format consultable à côté de la réponse et tester une demande structurée ainsi qu’une question libre.

### 35 · Un glissement horizontal sélectionne le mauvais élément

**XS · Reproduit avec Bun** · [operatePreviewSelection.ts L18](../src/services/operatePreviewSelection.ts#L18)

Dans la page de test, glisser de (125, 44) à (119, 44) sélectionne le paragraphe au lieu du lien visé au départ. Si le geste ne définit pas une zone, utiliser son point initial. Vérifier aussi un glissement vertical et une véritable sélection rectangulaire.

### 36 · Le premier chargement de page ignore « Arrêter »

**S · Reproduit avec Bun** · [operateBrowserSession.ts L134](../src/services/operateBrowserSession.ts#L134) · [operateBrowserSession.ts L275](../src/services/operateBrowserSession.ts#L275)

Retarder la création native, demander l’arrêt puis émettre la fin de chargement. La page revient alors que l’interface l’avait retirée. Mémoriser l’arrêt jusqu’à la création et ignorer la fin de navigation obsolète. Vérifier la commande native et la page affichée.

### 37 · Une fenêtre détachée peut rester sans onglet

**S · Lecture du code** · [operateBrowserSession.ts L247](../src/services/operateBrowserSession.ts#L247) · [operate_browser.rs L322](../src-tauri/src/operate_browser.rs#L322) · [detached.rs L81](../src-tauri/src/operate_browser/detached.rs#L81)

Le client cesse d’écouter avant confirmation de la fermeture. Si la vue native refuse de fermer, sa croix demande ensuite un rattachement sans destinataire. Conserver l’écouteur et l’onglet jusqu’à confirmation. Tester un échec suivi d’un rattachement ou d’une nouvelle fermeture.

## Modèles, connexions et préférences

### 38 · Le catalogue de modèles peut annoncer une fausse réussite

**S · Lecture du code** · [ModelsSettings.tsx L238](../src/components/settings/views/ai/ModelsSettings.tsx#L238) · [useProviderStore.ts L1728](../src/stores/useProviderStore.ts#L1728)

Lors d’un échec de détection, le service peut restituer le catalogue antérieur au lieu de rejeter l’appel. La vue annonce alors une actualisation réussie. Distinguer réussite, annulation et erreur dans le résultat. Tester ces trois issues, dont une modification concurrente des préférences.

### 39 · La synchronisation périodique peut annuler une découverte MCP

**S · Reproduit avec Bun** · [useToolsStore.ts L429](../src/stores/useToolsStore.ts#L429) · [useToolsStore.ts L136](../src/stores/useToolsStore.ts#L136) · [ToolsView.tsx L44](../src/components/settings/views/ToolsView.tsx#L44)

Pendant une découverte, injecter un instantané de statut du même serveur. L’objet représentant le serveur est recréé et la réponse est écartée, sans avertissement. Comparer la génération de configuration et la requête active. Vérifier qu’un simple changement de statut conserve les nouveaux outils.

### 40 · Changer d’adresse MCP conserve l’ancien catalogue

**XS · Lecture du code** · [MCPServersPanel.tsx L343](../src/components/settings/mcp/MCPServersPanel.tsx#L343) · [normalization.ts L40](../src/services/mcp/normalization.ts#L40)

Modifier l’URL d’un serveur après découverte. Les outils et la date issus de l’ancienne adresse restent visibles et consultables dans la recherche. Les invalider quand la connexion change. Vérifier qu’un renommage seul conserve le catalogue.

### 41 · Un formulaire MCP refuse certains caractères valides

**XS · Lecture du code** · [McpFormHost.tsx L108](../src/components/mcp/McpFormHost.tsx#L108) · [formElicitation.ts L202](../src/services/mcp/formElicitation.ts#L202)

Configurer un champ d’un caractère et saisir un emoji comme 😀. La limite HTML compte deux unités UTF-16 tandis que le validateur compte un point de code. Unifier le contrôle de longueur et vérifier qu’un emoji passe et que deux sont refusés.

### 42 · « Réessayer » perd la position dans Connect

**XS · Reproduit avec Bun** · [ConnectConsumerDialog.tsx L23](../src/components/connect/ConnectConsumerDialog.tsx#L23) · [consumerReader.ts L270](../src/services/macroPilot/consumerReader.ts#L270)

Après dix pages, lancer une capture ancrée et faire échouer la lecture. La reprise envoie une demande sans l’identifiant du message initial. Conserver l’ancre de la requête en erreur et réserver sa remise à zéro au retour explicite aux messages récents. Comparer les deux requêtes.

### 43 · La création d’une compétence réussie est annoncée en échec

**XS · Reproduit avec Bun** · [useSkillsStore.ts L240](../src/stores/useSkillsStore.ts#L240) · [useSkillsStore.ts L228](../src/stores/useSkillsStore.ts#L228)

Faire réussir la création puis échouer la liste des compétences. La commande renvoie une compétence, mais le store retourne ensuite `null`. Conserver le résultat et isoler la reprise du catalogue. Vérifier qu’aucune seconde création du même dossier n’est proposée.

### 44 · Macro accepte des noms de compétences qu’il refuse de réimporter

**XS · Lecture du code** · [mod.rs L345](../src-tauri/src/commands/skills/mod.rs#L345) · [mod.rs L1531](../src-tauri/src/commands/skills/mod.rs#L1531)

Les noms `mon_test` et `mon--test` survivent à la normalisation, mais le parseur Argentic les marque non conformes. Vérifier la conformité avant de créer le dossier. Tester les deux noms et le cycle création puis réimportation d’un nom valide.

### 45 · Deux écritures refusées laissent une préférence fictive

**S · Reproduit avec Bun** · [GeneralView.tsx L47](../src/components/settings/views/GeneralView.tsx#L47) · [GeneralView.tsx L102](../src/components/settings/views/GeneralView.tsx#L102)

Partir de 50 tours, valider 12 puis 20, rejeter les deux sauvegardes. Le champ affiche 12, jamais enregistré. Conserver la dernière valeur confirmée et vérifier le retour à 50 ainsi qu’un premier succès suivi d’un refus.

### 46 · Un thème en échec ne peut pas être réappliqué immédiatement

**XS · Lecture du code** · [ThemeProvider.tsx L267](../src/components/theme/ThemeProvider.tsx#L267) · [ThemeProvider.tsx L276](../src/components/theme/ThemeProvider.tsx#L276)

Choisir un thème hors cache et faire échouer son chargement. L’identifiant choisi reste actif alors que l’ancien thème est affiché. Rétablir le dernier identifiant appliqué si la requête est toujours courante, ou permettre une reprise explicite. Tester deux choix successifs du même thème.

### 47 · Le bilan filtré accorde un modèle au pluriel

**XS · Lecture du code** · [de.json L1955](../src/i18n/locales/de.json#L1955) · [es.json L1955](../src/i18n/locales/es.json#L1955) · [ModelsSettings.tsx L994](../src/components/settings/views/ai/ModelsSettings.tsx#L994)

En allemand et en espagnol, limiter l’action à un seul modèle puis activer ou désactiver le résultat. Les nouvelles chaînes utilisent systématiquement le pluriel. Adapter la formulation aux compteurs et vérifier les deux actions avec zéro, un et plusieurs succès.

## Bureau, clavier et notifications

### 48 · Le terminal ne retrouve plus une séquence grecque identique

**XS · Reproduit avec Bun** · [terminalSearch.ts L76](../src/services/terminalSearch.ts#L76)

Sur cinq colonnes, afficher `ΑΒΓΟΣΑ` et chercher `ΟΣ`. La révision initiale trouve deux cellules en ligne 0, colonne 3. La nouvelle concaténation avant passage en minuscules donne un sigma différent. Unifier σ et ς dans la comparaison en préservant les indices et la recherche entre lignes.

### 49 · Une flèche écrase la largeur mémorisée du graphe

**XS · Reproduit avec Bun** · [App.tsx L610](../src/App.tsx#L610) · [useAppStore.ts L183](../src/stores/useAppStore.ts#L183)

Avec une préférence de 600 px et une fenêtre de 700 px, le panneau est plafonné à 350 px. La flèche d’agrandissement déclenche l’enregistrement de 350 px malgré l’absence de déplacement possible. Ignorer une demande au plafond. Vérifier la réouverture à 600 px après agrandissement de la fenêtre.

### 50 · Un raccourci masque la navigation sans panneau de remplacement

**XS · Lecture du code** · [App.tsx L386](../src/App.tsx#L386) · [App.tsx L607](../src/App.tsx#L607)

Sur une vue Chat personnalisée sans panneau droit, utiliser son raccourci avec la navigation ouverte dans une fenêtre étroite. Le gestionnaire modifie les deux préférences sans vérifier la présence du panneau. Vérifier sa disponibilité avant toute mutation et tester une vue à deux volets.

### 51 · Ouvrir et fermer les réglages avec la même touche est refusé

**XS · Reproduit avec Bun** · [runtime.ts L132](../src/shortcuts/runtime.ts#L132) · [useGlobalShortcuts.ts L40](../src/hooks/useGlobalShortcuts.ts#L40)

Le détecteur déclare les deux commandes concurrentes alors que la fenêtre de réglages limite déjà les touches à la fermeture. Aligner la contrainte d’ouverture sur l’état fermé. Vérifier qu’une même combinaison ouvre puis ferme les réglages et que les vrais conflits restent refusés.

### 52 · Désactiver un raccourci fait disparaître le bouton focalisé

**XS · Reproduit avec Bun** · [ShortcutsView.tsx L301](../src/components/settings/views/ShortcutsView.tsx#L301)

Au clavier, désactiver une liaison ou rétablir sa valeur par défaut. Dans l’essai de désactivation, le bouton disparaît sans rendre le focus à la commande d’enregistrement. Transférer le focus au contrôle permanent de la même ligne et vérifier la position du focus après les deux opérations.

### 53 · Les notifications interactives ignorent le masquage de la croix

**XS · Reproduit avec Bun** · [toastService.tsx L875](../src/components/ui/toastService.tsx#L875) · [toastService.tsx L721](../src/components/ui/toastService.tsx#L721)

Créer une notification avec une action et `closeButton: false`. La commande de fermeture est toujours rendue. Transmettre l’option au composant interactif et tester sa présence par défaut puis son absence sur demande.

### 54 · « Ouvrir la conversation » peut faire disparaître l’alerte sans naviguer

**S · Lecture du code** · [useChatStore.ts L9459](../src/stores/useChatStore.ts#L9459) · [useChatStore.ts L6972](../src/stores/useChatStore.ts#L6972) · [toastService.tsx L705](../src/components/ui/toastService.tsx#L705)

Après un échec en file, changer de mode et utiliser le bouton de la notification. Un retour `false` de la sélection compte comme un succès. Rejoindre le mode adapté et conserver l’alerte si la sélection échoue. Tester aussi le cas du fil déjà supprimé.

### 55 · Un échec de chargement des réglages peut vider l’interface

**S · Reproduit avec Bun** · [App.tsx L81](../src/App.tsx#L81) · [main.tsx L92](../src/main.tsx#L92)

Dans la copie de test, rejeter la promesse d’import au premier affichage des réglages. Le panneau central disparaît de la racine React. Isoler les fenêtres chargées à la demande dans une frontière d’erreur locale. Tester fermeture et nouvelle tentative avec un nouveau chargeur, en gardant la zone de travail disponible.

## Mises à jour et fermeture

### 56 · Une préférence refusée entraîne la suppression du paquet prêt

**S · Reproduit avec Bun** · [useAppUpdateStore.ts L83](../src/stores/useAppUpdateStore.ts#L83) · [UpdateChannelSettings.tsx L109](../src/components/settings/views/UpdateChannelSettings.tsx#L109) · [appUpdater.ts L125](../src/services/appUpdater.ts#L125)

Avec une mise à jour disponible, faire échouer l’enregistrement du nouveau canal. La commande de nettoyage est quand même appelée pour l’ancien. Si l’écriture échoue, garder le paquet et resynchroniser le statut. Vérifier zéro suppression et la possibilité d’installer la version déjà prête.

### 57 · Les réglages affichent l’ancien canal à la réouverture

**S · Reproduit avec Bun** · [UpdateChannelSettings.tsx L91](../src/components/settings/views/UpdateChannelSettings.tsx#L91) · [UpdateChannelSettings.tsx L109](../src/components/settings/views/UpdateChannelSettings.tsx#L109)

Choisir Preview, retarder la sauvegarde, démonter puis remonter les réglages avant la réponse. Stable reste coché alors que Preview est enregistré. Publier le canal confirmé dans un état partagé. Tester que la seconde fenêtre se met à jour sans réouverture supplémentaire.

### 58 · Une erreur d’installation est affichée deux fois

**XS · Reproduit avec Bun** · [UpdateModal.tsx L121](../src/components/updates/UpdateModal.tsx#L121) · [useAppUpdateStore.ts L316](../src/stores/useAppUpdateStore.ts#L316) · [appUpdater.ts L138](../src/services/appUpdater.ts#L138)

L’échec d’activation produit le même texte traduit dans le titre et la description de l’alerte. Omettre le détail identique dans les deux branches de notification. Vérifier les arguments complets de la notification en cas de refus et d’erreur native.

### 59 · Une erreur de nettoyage reste dans l’ancienne langue

**XS · Lecture du code** · [useAppUpdateStore.ts L97](../src/stores/useAppUpdateStore.ts#L97) · [UpdateChannelSettings.tsx L313](../src/components/settings/views/UpdateChannelSettings.tsx#L313) · [UpdateModal.tsx L218](../src/components/updates/UpdateModal.tsx#L218)

Après un nettoyage refusé, changer de langue. Le titre est retraduit, le détail provient d’une chaîne figée dans le store. Conserver le type d’opération et traduire au rendu. Vérifier les réglages et la modale sans relancer le nettoyage.

### 60 · Une installation Windows interrompue peut sembler prête

**M · Lecture du code** · [app_updates.rs L1225](../src-tauri/src/app_updates.rs#L1225) · [app_updates.rs L1364](../src-tauri/src/app_updates.rs#L1364) · [appUpdater.ts L82](../src/services/appUpdater.ts#L82)

L’installateur est lancé après écriture de la phase d’activation. Si l’ancienne version redémarre sans résultat ni marqueur de fermeture, le client ne regarde que la présence d’une erreur. Conserver un état distinct pour une activation non confirmée. Tester l’interruption, la réussite et un installateur encore en cours sur Windows.

### 61 · Un échec durable de SQLite peut empêcher la fermeture normale

**M · Lecture du code** · [app_shutdown.rs L73](../src-tauri/src/app_shutdown.rs#L73) · [db_state.rs L187](../src-tauri/src/core/db_state.rs#L187) · [useWindowRestoration.ts L537](../src/hooks/useWindowRestoration.ts#L537)

Le gestionnaire annule la fermeture puis interroge la base pour recenser le travail actif. Si son initialisation échoue durablement, la reprise répète la même erreur. Prévoir une sortie contrôlée lorsque le moteur prouve l’absence de travail. Tester aussi le cas où l’activité reste inconnue et doit bloquer la sortie.

## Git, contrôles et documentation

### 62 · Un nom de branche est tronqué sous WSL

**XS · Reproduit en Rust isolé** · [operations.rs L729](../src-tauri/src/git/operations.rs#L729)

Sur un dépôt jetable, Git restitue le nom complet « feature test » avec une espace insécable U+00A0. Le parseur Rust WSL extrait seulement « feature ». Délimiter les champs selon la syntaxe Git en préservant les espaces Unicode. Tester une branche avec et sans suivi.

### 63 · Le statut WSL peut ignorer les fichiers non suivis

**XS · Reproduit avec Git** · [operations.rs L897](../src-tauri/src/git/operations.rs#L897) · [operations.rs L2345](../src-tauri/src/git/operations.rs#L2345)

Avec `status.showUntrackedFiles=no`, la commande utilisée ne renvoie aucune des deux créations imbriquées. L’ajout de `--untracked-files=all` rend les deux chemins, comme dans l’autre lecteur WSL. Aligner les commandes et vérifier que le statut signale un dépôt modifié.

### 64 · Le contrôle rapide oublie les tests d’un fichier supprimé

**XS · Reproduit avec le sélecteur** · [fast-local-checks.mjs L119](../dev/ci/fast-local-checks.mjs#L119)

Simuler l’absence de `terminalSearch.ts` dans le sélecteur. Son test direct passe de la liste attendue à une liste vide. Conserver les sources supprimées dans le calcul des dépendances et filtrer seulement les tests exécutables. Vérifier aussi un renommage.

### 65 · Le contrôle de publication ne regarde pas la référence de destination

**XS · Lecture du code** · [pre-push.mjs L138](../dev/ci/pre-push.mjs#L138) · [release.yml L5](../.github/workflows/release.yml#L5)

Pour une branche locale envoyée vers un tag distant de version, le hook ne reconnaît ni branche distante ni tag local. Le workflow s’appuie sur le tag distant. Classer la destination puis refuser les références discordantes. Tester avec une entrée synthétique du hook sans envoi.

### 66 · Le guide omet un prérequis du premier lancement Argentic

**XS · Lecture du code** · [getting-started.md L60](../docs/user-guide/getting-started.md#L60) · [agsdl_runtime_adapter.rs L78](../src-tauri/src/agsdl_runtime_adapter.rs#L78) · [LaunchWindow.test.tsx L221](../src/components/operate/launch/LaunchWindow.test.tsx#L221)

Sur un profil vierge utilisant ce moteur, la seule configuration des connexions IA ne suffit pas. Le guide passe directement au message de départ. Ajouter le cas où Macro demande un fichier de configuration Argentic et expliquer son import. Vérifier que le lancement devient disponible après contrôle du fichier.

### 67 · La validation depuis les sources omet le binaire auxiliaire

**XS · Lecture du code** · [INSTALL.md L137](../INSTALL.md#L137) · [tauri.conf.json L16](../src-tauri/tauri.conf.json#L16) · [check-profiles.mjs L117](../dev/ci/check-profiles.mjs#L117)

Le guide enchaîne les contrôles avec les tests Cargo sans construire le binaire déclaré par Tauri. La CI le construit explicitement. Ajouter `bun run build:ai-runtime` avant les tests Rust et vérifier la séquence sur une copie sans binaire préexistant.

## Deux compléments de couverture hors décompte

La lecture des 52 attributs `#[ignore]` dans les sources Rust ne permet pas de conclure à 52 défauts. Plusieurs scénarios servent d’entrées de sous-processus ou demandent des ressources externes. Deux tests déterministes compléteraient utilement les contrôles du premier audit.

- [Fournisseur défini uniquement dans la configuration](../src-tauri/src/db/repository.rs#L2308) — Charger une définition valide sans ligne de statut SQLite. Vérifier la présence du fournisseur, l’absence de métadonnées de connexion persistées et une seule consultation du trousseau simulé.
- [Diagnostic Claude](../src-tauri/src/agsdl_host_claude/mod.rs#L271) — Faire remonter `CLAUDE_PROFILE_UNQUALIFIED` dans le catalogue et vérifier que le statut garde son code. Les deux indisponibilités volontairement tolérées doivent toujours produire un catalogue vide.
