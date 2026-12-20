# Inventar – common tasks.  Run `make` (or `make help`) to list them.
SHELL := /bin/bash
.DEFAULT_GOAL := help

# The container runs as the host user that owns ./data (writable bind mount).
export APP_UID := $(shell id -u)
export APP_GID := $(shell id -g)

COMPOSE := docker compose -f docker-compose.yml
DEV     := $(COMPOSE) -f docker-compose.dev.yml
PROD    := $(COMPOSE) -f docker-compose.prod.yml
LAN_IP  := $(shell hostname -I 2>/dev/null | awk '{print $$1}')

.PHONY: help setup install env-check data \
        dev dev-https dev-http dev-local dev-local-https dev-local-http dev-down dev-logs cert emulator \
        build prod up down restart logs ps shell update \
        backup restore barcodes demo-dxf test clean

help: ## Show this help
	@grep -hE '^[a-zA-Z_ -]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

# ---------------------------------------------------------------- config
setup: ## Create .env with random secrets (once) and the data folder
	@if [ -f .env ]; then echo ".env already exists - not touching it."; else \
	  cp .env.example .env; \
	  pw=$$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 16); \
	  pin=$$(shuf -i 100000-999999 -n 1); \
	  sec=$$(openssl rand -hex 32); \
	  sed -i "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=$$pw|; s|^COUNTER_PIN=.*|COUNTER_PIN=$$pin|; s|^SECRET=.*|SECRET=$$sec|" .env; \
	  echo "Created .env"; echo "  Admin password : $$pw"; echo "  Phone PIN      : $$pin"; \
	  echo "Edit DOMAIN / TRAEFIK_* in .env before 'make prod'."; \
	fi
	@$(MAKE) --no-print-directory data

data:
	@mkdir -p data/backups data/certs

env-check:
	@test -f .env || { echo "No .env - run 'make setup' first."; exit 1; }

install: ## Install node dependencies locally (for dev-local)
	npm install

# ---------------------------------------------------------------- development
# Phones only allow the camera on HTTPS, so dev runs on HTTPS (local dev CA) by default.
dev dev-https: env-check data cert ## Dev in Docker on HTTPS, LAN-reachable (camera works on phones), auto-reload
	@echo "Dev: https://localhost:$${DEV_PORT:-3000}  |  Phone: https://$(LAN_IP):$${DEV_PORT:-3000}  (admin: /admin)"
	@echo "Once per phone, for offline mode: install https://$(LAN_IP):$${DEV_PORT:-3000}/dev-ca.crt (see README)."
	TLS_CERT=/data/certs/dev.crt TLS_KEY=/data/certs/dev.key TLS_CA=/data/certs/dev-ca.crt $(DEV) up --build

dev-http: env-check data ## Dev in Docker on plain HTTP (camera only works on localhost)
	@echo "Dev: http://localhost:$${DEV_PORT:-3000}  |  LAN: http://$(LAN_IP):$${DEV_PORT:-3000}  (no camera on phones)"
	$(DEV) up --build

dev-local dev-local-https: env-check data cert ## Dev without Docker on HTTPS (Node 22, run 'make install' first)
	@echo "Dev: https://localhost:3000  |  Phone: https://$(LAN_IP):3000  (admin: /admin)"
	@echo "Once per phone, for offline mode: install https://$(LAN_IP):3000/dev-ca.crt (see README)."
	HOST=0.0.0.0 DATA_DIR=./data TLS_CERT=data/certs/dev.crt TLS_KEY=data/certs/dev.key TLS_CA=data/certs/dev-ca.crt node --env-file=.env --watch-path=server server/index.js

dev-local-http: env-check data ## Dev without Docker on plain HTTP
	HOST=0.0.0.0 DATA_DIR=./data node --env-file=.env --watch-path=server server/index.js

dev-down: ## Stop the dev containers
	$(DEV) down

dev-logs: ## Follow dev logs
	$(DEV) logs -f

emulator: ## Open the phone app in the Android emulator (run 'make dev-http' or 'make dev-local-http' first)
	@scripts/emulator.sh

cert: data ## Dev HTTPS certificates: local CA (install once on phones) + server cert for this LAN IP
	@scripts/dev-cert.sh data/certs "$(LAN_IP)"

# ---------------------------------------------------------------- production
build: env-check ## Build the production image
	$(PROD) build

prod up: env-check data ## Build and start in production (behind Traefik)
	$(PROD) up -d --build
	@$(PROD) ps

down: ## Stop production
	$(PROD) down

restart: ## Restart production
	$(PROD) restart

logs: ## Follow production logs
	$(PROD) logs -f --tail=200

ps: ## Container status
	$(PROD) ps

shell: ## Shell inside the running container
	$(PROD) exec app sh

update: env-check ## git pull, rebuild and restart production
	git pull --ff-only
	$(PROD) up -d --build

# ---------------------------------------------------------------- data
backup: ## Backup the database now (data/backups/manual-*.db)
	@if $(PROD) ps --status running --services 2>/dev/null | grep -q app; then \
	  $(PROD) exec app node scripts/backup.js; \
	else DATA_DIR=./data node scripts/backup.js; fi

restore: ## Restore a backup: make restore FILE=data/backups/xyz.db
	@test -n "$(FILE)" && test -f "$(FILE)" || { echo "Usage: make restore FILE=data/backups/<file>.db"; exit 1; }
	@read -p "Replace the current database with $(FILE)? [y/N] " ok && [ "$$ok" = "y" ]
	-$(PROD) stop app
	@cp data/inventar.db data/backups/before-restore-$$(date +%Y%m%d-%H%M%S).db 2>/dev/null || true
	rm -f data/inventar.db-wal data/inventar.db-shm
	cp "$(FILE)" data/inventar.db
	$(PROD) start app

demo-dxf: ## Write the demo DXF (hardware store, 3 levels) to public/admin/demo/
	node scripts/demo-dxf.js

test: ## Run the tests
	node --test "test/**/*.test.js"

barcodes: ## Printable barcode labels: make barcodes CSV=products.csv [OUT=barcodes.html]
	@test -n "$(CSV)" || { echo "Usage: make barcodes CSV=path/to/products.csv [OUT=barcodes.html]"; exit 1; }
	node scripts/barcode-sheet.js "$(CSV)" "$(or $(OUT),barcodes.html)"

clean: ## Remove containers and the local image (keeps ./data)
	-$(PROD) down --rmi local
	-$(DEV) down --rmi local
