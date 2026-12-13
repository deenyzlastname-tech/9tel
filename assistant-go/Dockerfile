FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /claw .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates && adduser -D -u 10001 claw
COPY --from=build /claw /usr/local/bin/claw
COPY skills /app/skills
WORKDIR /app
USER claw
ENV CLAW_DATA_DIR=/data CLAW_SKILLS_DIR=/app/skills
VOLUME /data
EXPOSE 8080
CMD ["claw", "serve"]
