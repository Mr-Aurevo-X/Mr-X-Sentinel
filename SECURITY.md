# Politique de sécurité

## Versions supportées

**Maintenance : sans engagement.** L’auteur peut publier des corrections ponctuelles sur `main`, sans promesse ni délai. Utilisez la release v2.0.1 ou `main` : la v2.0.0 n’est pas corrigée. Le dépôt original ([Mr-Aurevo-X/Mr-X-Sentinel](https://github.com/Mr-Aurevo-X/Mr-X-Sentinel), branche `main`) **reste public** pour que chacun récupère le code. Les évolutions se font sur les forks.

Les forks et instances auto-hébergées sont sous la **seule** responsabilité de leur opérateur.

## Signaler une vulnérabilité

Ne crée **pas** d’issue publique pour une faille exploitable.

Tu peux écrire en privé via GitHub ([@Mr-Aurevo-X](https://github.com/Mr-Aurevo-X)) ou l’onglet **Security → Report a vulnerability**. Inclue si possible : commit, impact estimé, étapes de reproduction.

**Aucun délai ni correctif n’est promis.** Un signalement peut rester sans suite. Ce n’est **pas** une invitation à contribuer : pas de PR, pas de patch sur ce dépôt. Le code original tel que publié reste la référence ; un fork modifié n’engage pas Mr-Aurevo-X.

## Périmètre

- Bot Discord (`apps/bot`), dashboard (`apps/dashboard`), packages (`packages/*`) **tels que dans ce dépôt**.
- Garde ton `.env` privé. Ne partage jamais ton token de bot ni ton client secret.
