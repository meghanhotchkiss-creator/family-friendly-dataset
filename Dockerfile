# The Scout travel graph: API and browser, one process, one port.
#
# Built in two steps on purpose:
#
#   npm run data:seed          # fetch upstream data and build data/processed/scout.db
#   docker build -t scout .    # copy that database into the image
#
# The database is baked in rather than built here, so the image is immutable
# and needs no network at run time: a container starts serving in under a
# second and cannot drift from the data it was tested against. Refreshing the
# data is a rebuild, which is the right shape for a graph that changes daily
# at the source and never at the edge.
FROM node:22-slim

# Node 22 strips the types at load, and the platform has no runtime
# dependencies, so there is no install step and no node_modules in the image.
WORKDIR /app

COPY package.json tsconfig.json ./
COPY scout/ ./scout/
COPY data/processed/scout.db ./data/processed/scout.db

# SQLite in WAL mode writes -wal and -shm beside the database, so that one
# directory has to stay writable even though the data is read-only in practice.
RUN chown -R node:node /app/data
USER node

ENV PORT=8787 NODE_ENV=production
EXPOSE 8787

# Hits a route that reads the database, so a container with an unreadable or
# empty graph reports unhealthy instead of answering 200 from an empty shell.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/stats').then(r=>r.json()).then(s=>process.exit(s.counts.airports>0?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "scout/cli/api-serve.ts"]
