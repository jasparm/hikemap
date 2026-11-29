FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN go tool templ generate && CGO_ENABLED=0 go build -o /hikemap .

FROM scratch
# The server calls HTTPS providers (map tiles, Overpass), so it needs CA certificates.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /hikemap /hikemap
EXPOSE 8004
ENTRYPOINT ["/hikemap"]
