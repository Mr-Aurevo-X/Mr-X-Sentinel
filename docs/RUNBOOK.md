# Runbook — Mr-X Sentinel (production)

Runbook optionnel pour un déploiement que **tu** héberges : [FakeVPS](https://github.com/Mr-Aurevo-X/FakeVPS) (**local**, pas 24/7) ou **ton** VPS (machine distante, à toi). L’auteur n’héberge pas ton instance.

## Premier déploiement

1. Copier [`.env.production.example`](../.env.production.example) → `.env`.
2. Renseigner : `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `POSTGRES_PASSWORD`, `NEXTAUTH_SECRET`, `NEXTAUTH_URL`, `DISCORD_CLIENT_SECRET`, `LAVALINK_PASSWORD`.
3. OAuth Discord : redirect `https://VOTRE_DOMAINE/api/auth/callback/discord`.
4. Lancer : `docker compose -f docker-compose.prod.yml --env-file .env up -d --build`
5. Vérifier : `curl -s http://localhost:3000/api/health`
6. Slash commands : `pnpm --filter @sentinel/bot deploy-commands`

Node **22 LTS** (22.13 ou plus) pour le déploiement des slash commands hors Docker (pas Node 24+).

## Profils Compose

| Commande | Services |
|----------|----------|
| `docker compose -f docker-compose.prod.yml up -d` | core (postgres, redis, migrate, bot, worker, dashboard) |
| `... --profile music up -d` | + Lavalink |

## Mise à jour

```bash
git pull
docker compose -f docker-compose.prod.yml --env-file .env up -d --build
```

Avec la musique, relancer aussi Lavalink (il ne lit `lavalink/application.yml` qu’au démarrage) :

```bash
docker compose -f docker-compose.prod.yml --env-file .env --profile music up -d --force-recreate lavalink
```

## Dépannage rapide

| Symptôme | Action |
|----------|--------|
| Dashboard 503 | Vérifier Postgres (`DATABASE_URL`), logs `dashboard` |
| Bot offline | Token Discord, intents Portal, logs `bot` |
| `/music play` KO | Profile `music`, Lavalink up ; pas de lien HTTP brut |

## Santé

- Dashboard : `GET /api/health`
- Bot : log JSON `sentinel_boot_health` au démarrage
- Snapshots auto : le **worker** (pas le process bot) capture toutes les 6 h, prune 12 `auto`, garde les `manual`
- Dashboard : une instance suffit ; le rate-limit restore/lockdown est **in-memory** (pas multi-replica)

Voir aussi [`DEPLOY_VPS.md`](DEPLOY_VPS.md).
