FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /claw .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates su-exec && adduser -D -u 10001 claw
COPY --from=build /claw /usr/local/bin/claw
COPY skills /app/skills
COPY agent /app/agent
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /data && chown claw:claw /data
WORKDIR /app
# Starts as root only long enough to fix /data ownership, then runs as "claw".
ENV CLAW_DATA_DIR=/data CLAW_SKILLS_DIR=/app/skills CLAW_AGENT_DIR=/app/agent
EXPOSE 8080
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["claw", "serve"]
