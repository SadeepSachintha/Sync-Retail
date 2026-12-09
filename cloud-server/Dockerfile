FROM node:24-slim

WORKDIR /app

# Install production dependencies only
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source code
COPY . .

# Ensure data directory exists and run as non-root user
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 4000

CMD ["npm", "start"]
