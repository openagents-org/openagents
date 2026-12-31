.PHONY: dev stop test migrate build workspace

# Start all services (db + backend + frontend)
dev:
	docker compose up --build

# Start only the backend (db + backend, no frontend)
dev-backend:
	docker compose up --build db backend

# Create a workspace on the local stack and print the link that opens it
workspace:
	@curl -fsS -X POST http://localhost:8000/v1/workspaces \
		-H "Content-Type: application/json" -d '{"name": "$(or $(name),my-workspace)"}' \
		| python3 -c "import json,sys; d=json.load(sys.stdin)['data']; print('Workspace:', d['name']); print('Open:     http://localhost:3000/?token=' + d['token']); print('Token:    ' + d['token'])"

# Stop all services
stop:
	docker compose down

# Run backend tests
test:
	cd backend && python -m pytest tests/ -v

# Run Alembic migrations
migrate:
	cd backend && alembic upgrade head

# Create a new Alembic migration
migration:
	cd backend && alembic revision --autogenerate -m "$(msg)"

# Build Docker images
build:
	docker compose build

# Delete the database volume; the next `make dev` starts from an empty one
reset-db:
	docker compose down -v
	@echo "Database removed. Run 'make dev' to start again from an empty one."

# Lint
lint:
	cd backend && python -m ruff check app/
