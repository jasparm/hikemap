package main

//go:generate go tool templ generate

import (
	"archive/zip"
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/a-h/templ"
)

//go:embed static
var staticFiles embed.FS

const userAgent = "hikemap (personal hike planner)"

type layer struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	MinZoom     int    `json:"minzoom"`
	MaxZoom     int    `json:"maxzoom"`
	Attribution string `json:"attribution"`
	// Bounds is west, south, east, north; the browser requests no tiles outside it.
	Bounds *[4]float64 `json:"bounds,omitempty"`
	// Overlay is the checkbox label for a transparent layer drawn over the base map; empty for base maps.
	// Layers sharing a label share one checkbox.
	Overlay string `json:"overlay"`
	// url is the provider template: {z} {x} {y}, or {bbox} for services that render by bounding box.
	url string
}

func base(id, name string, maxZoom int, attribution, url string) layer {
	return layer{ID: id, Name: name, MaxZoom: maxZoom, Attribution: attribution, url: url}
}

func arcgis(service string) string {
	return "https://" + service + "/MapServer/tile/{z}/{y}/{x}"
}

// officialTracks labels the checkbox shared by every government track layer, including the
// Victorian and South Australian ones the browser draws as vector lines (see app.js).
const officialTracks = "Official tracks (NSW, ACT, QLD, TAS, WA, VIC, SA)"

// govTrack is a walking-track overlay rendered on demand by an ArcGIS MapServer, restyled to one
// line style so every state looks the same. where filters the layers to walking tracks; "" keeps all.
// minZoom is the lowest zoom the service still draws at (they go blank beyond a scale limit).
func govTrack(id, attribution string, minZoom int, bounds [4]float64, service, where string, layerIDs ...int) layer {
	type object = map[string]any
	var dynamic []object
	for _, layerID := range layerIDs {
		entry := object{
			"id":     layerID,
			"source": object{"type": "mapLayer", "mapLayerId": layerID},
			"drawingInfo": object{"renderer": object{"type": "simple", "symbol": object{
				"type": "esriSLS", "style": "esriSLSSolid", "color": []int{90, 50, 255, 255}, "width": 2,
			}}},
		}
		if where != "" {
			entry["definitionExpression"] = where
		}
		dynamic = append(dynamic, entry)
	}
	encoded, err := json.Marshal(dynamic)
	if err != nil {
		panic(err)
	}
	return layer{
		ID: id, MinZoom: minZoom, MaxZoom: 17, Attribution: attribution, Bounds: &bounds, Overlay: officialTracks,
		url: service + "/export?bbox={bbox}&bboxSR=3857&imageSR=3857&size=512,512&format=png32&transparent=true&f=image&dynamicLayers=" + url.QueryEscape(string(encoded)),
	}
}

// layers are the base maps and overlays. A base map's MaxZoom is the deepest zoom the service was seen to serve real tiles at.
var layers = []layer{
	base("osm", "OpenStreetMap", 19, "&copy; OpenStreetMap contributors", "https://tile.openstreetmap.org/{z}/{x}/{y}.png"),
	base("opentopo", "OpenTopoMap", 17, "Map data &copy; OpenStreetMap contributors, SRTM | Map style &copy; OpenTopoMap (CC-BY-SA)", "https://tile.opentopomap.org/{z}/{x}/{y}.png"),
	base("ga", "Australia: GA National Base Map", 16, "&copy; Commonwealth of Australia (Geoscience Australia), CC BY 4.0", arcgis("services.ga.gov.au/gis/rest/services/NationalBaseMap")),
	base("nsw", "NSW: Topo Map", 16, "&copy; State of New South Wales (Spatial Services)", arcgis("maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Topo_Map")),
	base("vic", "VIC: Vicmap Basemap", 18, "Vicmap Basemap &copy; State of Victoria", "https://base.maps.vic.gov.au/wmts/CARTO_WM_256/EPSG:3857:256/{z}/{x}/{y}.png"),
	base("tas", "TAS: LIST Topographic", 18, "&copy; State of Tasmania, CC BY 3.0 AU", arcgis("services.thelist.tas.gov.au/arcgis/rest/services/Basemaps/Topographic")),
	base("tasmap", "TAS: Tasmap Raster", 16, "&copy; State of Tasmania, CC BY-NC-ND 3.0 AU", arcgis("services.thelist.tas.gov.au/arcgis/rest/services/Basemaps/TasmapRaster")),
	base("qld", "QLD: QTopo", 18, "&copy; State of Queensland", arcgis("spatial-gis.information.qld.gov.au/arcgis/rest/services/Basemaps/QldMap_Topo")),
	base("sa", "SA: Topographic", 19, "&copy; Government of South Australia", arcgis("maps.sa.gov.au/arcgis/rest/services/BaseMaps/Topographic_wmas")),

	{ID: "waymarked", MaxZoom: 17, Attribution: "Walks overlay &copy; waymarkedtrails.org (CC BY-SA)", Overlay: "Named walks (Waymarked Trails)",
		url: "https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png"},

	// NSW pathways; the same service covers the ACT.
	govTrack("gov-nsw", "Tracks &copy; State of New South Wales (Spatial Services)", 12, [4]float64{140.99, -37.51, 153.64, -28.15},
		"https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Transport_Theme/MapServer", "classsubtype=6", 5),
	// Queensland parks: walking tracks and Great Walks.
	govTrack("gov-qld-parks", "Tracks &copy; State of Queensland (Department of Environment and Science)", 11, [4]float64{137.99, -29.18, 153.56, -9.9},
		"https://spatial-gis.information.qld.gov.au/arcgis/rest/services/Environment/ParksTerrestrialProtectedAreas/MapServer", "", 5, 6),
	// Queensland statewide walkways and non-vehicle tracks, including outside parks.
	govTrack("gov-qld", "Tracks &copy; State of Queensland", 10, [4]float64{137.99, -29.18, 153.56, -9.9},
		"https://spatial-gis.information.qld.gov.au/arcgis/rest/services/Transportation/RoadsAndTracks/MapServer",
		"class='Walkway' OR (class='Track' AND sub_class='Non vehicular track')", 10),
	govTrack("gov-tas", "Tracks: the LIST &copy; State of Tasmania, CC BY 3.0 AU", 12, [4]float64{143.8, -43.7, 148.5, -39.5},
		"https://services.thelist.tas.gov.au/arcgis/rest/services/Public/TopographyAndRelief/MapServer", "TRAN_CLASS<>'Ferry' AND STATUS<>'Closed'", 24),
	// WA publishes only its long trails (Bibbulmun, Cape to Cape).
	govTrack("gov-wa", "Trails &copy; DBCA / Landgate SLIP, CC BY-NC 4.0", 7, [4]float64{112.9, -35.2, 129.0, -13.6},
		"https://services.slip.wa.gov.au/public/rest/services/SLIP_Public_Services/Transport/MapServer", "trl_trail_type<>'Munda Biddi Cycle Trail'", 31),
}

func main() {
	brouterURL := os.Getenv("BROUTER_URL")
	if brouterURL == "" {
		brouterURL = "http://localhost:17777"
	}

	tileCacheDir := os.Getenv("TILE_CACHE_DIR")
	if tileCacheDir == "" {
		tileCacheDir = "tilecache"
	}

	mux := http.NewServeMux()
	// Changes on every restart so browsers and proxies refetch app.js and app.css after a deploy.
	version := strconv.FormatInt(time.Now().Unix(), 36)
	mux.Handle("GET /{$}", templ.Handler(page(version)))
	mux.Handle("GET /static/", http.FileServerFS(staticFiles))
	mux.HandleFunc("GET /api/route", routeHandler(brouterURL))
	mux.HandleFunc("GET /api/camps", campsHandler)
	mux.HandleFunc("GET /tiles/{layer}/{z}/{x}/{y}", tileHandler(tileCacheDir))
	mux.HandleFunc("GET /api/tracks/sa", saTrailsHandler)
	go refresh("camps", time.Hour, &camps, fetchCamps)
	go refresh("sa trails", 24*time.Hour, &saTrails, fetchSATrails)
	go evictTiles(tileCacheDir)

	log.Println("listening on :8005, brouter at", brouterURL)
	log.Fatal(http.ListenAndServe(":8005", mux))
}

// parsePoint parses "lon,lat" and rejects anything outside valid ranges.
func parsePoint(s string) (lon, lat float64, err error) {
	a, b, ok := strings.Cut(s, ",")
	if !ok {
		return 0, 0, errors.New("want lon,lat")
	}
	lon, errLon := strconv.ParseFloat(a, 64)
	lat, errLat := strconv.ParseFloat(b, 64)
	// The range comparisons also reject NaN.
	if errLon != nil || errLat != nil || !(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90) {
		return 0, 0, errors.New("want lon,lat within -180..180,-90..90")
	}
	return lon, lat, nil
}

// routeHandler proxies one walking leg (from -> to) to BRouter and returns its GeoJSON.
func routeHandler(brouterURL string) http.HandlerFunc {
	client := &http.Client{Timeout: 60 * time.Second}
	return func(w http.ResponseWriter, r *http.Request) {
		fromLon, fromLat, err := parsePoint(r.URL.Query().Get("from"))
		if err != nil {
			http.Error(w, "from: "+err.Error(), http.StatusBadRequest)
			return
		}
		toLon, toLat, err := parsePoint(r.URL.Query().Get("to"))
		if err != nil {
			http.Error(w, "to: "+err.Error(), http.StatusBadRequest)
			return
		}

		// hiking-open is hiking-mountain with access=private/no ways allowed (see hiking-open.brf).
		profile := "hiking-mountain"
		if r.URL.Query().Get("restricted") == "1" {
			profile = "hiking-open"
		}
		u := fmt.Sprintf("%s/brouter?lonlats=%f,%f|%f,%f&profile=%s&alternativeidx=0&format=geojson",
			brouterURL, fromLon, fromLat, toLon, toLat, profile)
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, u, nil)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		resp, err := client.Do(req)
		if err != nil {
			log.Println("brouter:", err)
			http.Error(w, "routing engine unreachable", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()

		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		w.WriteHeader(resp.StatusCode)
		if _, err := io.Copy(w, resp.Body); err != nil {
			log.Println("brouter copy:", err)
		}
	}
}

// camps holds the latest campsite snapshot as GeoJSON; nil until the first fetch succeeds.
var camps atomic.Pointer[[]byte]

const campsQuery = `[out:json][timeout:300];area["ISO3166-1"="AU"][admin_level=2]->.a;` +
	`(nwr["tourism"~"^(camp_site|caravan_site|wilderness_hut|alpine_hut)$"](area.a);nwr["amenity"="toilets"](area.a););out center tags;`

func campsHandler(w http.ResponseWriter, r *http.Request) {
	data := camps.Load()
	if data == nil {
		http.Error(w, "campsites still loading, reload in a minute or two", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/geo+json")
	w.Write(*data)
}

// refresh re-fetches a snapshot on a fixed interval, keeping the previous one when a fetch fails.
func refresh[T any](name string, every time.Duration, store *atomic.Pointer[T], fetch func() (T, error)) {
	for {
		wait := every
		value, err := fetch()
		if err != nil {
			log.Println(name+":", err)
			wait = 5 * time.Minute
		} else {
			store.Store(&value)
			log.Println(name + ": loaded")
		}
		time.Sleep(wait)
	}
}

// fetchCamps pulls every Australian campsite, caravan park, hut and public toilet from OpenStreetMap as GeoJSON.
func fetchCamps() ([]byte, error) {
	req, err := http.NewRequest(http.MethodPost, "https://overpass-api.de/api/interpreter",
		strings.NewReader(url.Values{"data": {campsQuery}}.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", userAgent)
	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("overpass status %s", resp.Status)
	}

	type position struct{ Lat, Lon float64 }
	var result struct {
		Elements []struct {
			position
			Center *position
			Tags   map[string]string
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}
	// Overpass answers 200 with no elements when the query times out server-side.
	if len(result.Elements) == 0 {
		return nil, errors.New("overpass returned no elements")
	}

	features := make([]map[string]any, 0, len(result.Elements))
	for _, element := range result.Elements {
		at := element.position
		if element.Center != nil {
			at = *element.Center
		}
		kind := "camp"
		switch tourism := element.Tags["tourism"]; {
		case tourism == "caravan_site":
			kind = "caravan"
		case tourism == "wilderness_hut" || tourism == "alpine_hut":
			kind = "hut"
		case tourism != "camp_site":
			kind = "toilet"
		case element.Tags["backcountry"] == "yes" || element.Tags["camp_site"] == "basic":
			kind = "bush"
		}
		features = append(features, map[string]any{
			"type":       "Feature",
			"geometry":   map[string]any{"type": "Point", "coordinates": []float64{at.Lon, at.Lat}},
			"properties": map[string]string{"kind": kind, "name": element.Tags["name"]},
		})
	}
	return json.Marshal(map[string]any{"type": "FeatureCollection", "features": features})
}

const (
	tileMaxAge     = 30 * 24 * time.Hour
	tileCacheLimit = 30 << 30 // bytes
)

// tileHandler serves base map tiles from the disk cache, fetching from the provider
// when a tile is missing or older than tileMaxAge. A stale tile is served if the re-fetch fails.
func tileHandler(cacheDir string) http.HandlerFunc {
	client := &http.Client{Timeout: 30 * time.Second}
	return func(w http.ResponseWriter, r *http.Request) {
		i := slices.IndexFunc(layers, func(l layer) bool { return l.ID == r.PathValue("layer") })
		z, errZ := strconv.Atoi(r.PathValue("z"))
		x, errX := strconv.Atoi(r.PathValue("x"))
		y, errY := strconv.Atoi(r.PathValue("y"))
		if i < 0 || errZ != nil || errX != nil || errY != nil ||
			z < layers[i].MinZoom || z > layers[i].MaxZoom || x < 0 || x >= 1<<z || y < 0 || y >= 1<<z {
			http.NotFound(w, r)
			return
		}
		zs, xs, ys := strconv.Itoa(z), strconv.Itoa(x), strconv.Itoa(y)
		path := filepath.Join(cacheDir, layers[i].ID, zs, xs, ys)

		info, statErr := os.Stat(path)
		if statErr != nil || time.Since(info.ModTime()) > tileMaxAge {
			// {bbox} is the tile's extent in web mercator metres, for services that render by bounding box.
			const world = 20037508.342789244
			size := 2 * world / float64(int(1)<<z)
			bbox := fmt.Sprintf("%f,%f,%f,%f", -world+float64(x)*size, world-float64(y+1)*size, -world+float64(x+1)*size, world-float64(y)*size)
			upstream := strings.NewReplacer("{z}", zs, "{x}", xs, "{y}", ys, "{bbox}", bbox).Replace(layers[i].url)
			status, err := fetchTile(r, client, upstream, path)
			if err != nil && statErr != nil {
				if status != http.StatusNotFound && r.Context().Err() == nil {
					log.Println("tile:", upstream, err)
				}
				http.Error(w, err.Error(), status)
				return
			}
		}
		w.Header().Set("Cache-Control", "public, max-age=604800")
		http.ServeFile(w, r, path)
	}
}

// fetchTile downloads one tile to path. On failure it returns the HTTP status to answer with.
func fetchTile(r *http.Request, client *http.Client, upstream, path string) (int, error) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, upstream, nil)
	if err != nil {
		return http.StatusInternalServerError, err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return http.StatusBadGateway, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return http.StatusNotFound, errors.New("no tile here")
	}
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "image/") {
		return http.StatusBadGateway, fmt.Errorf("provider answered %s %s", resp.Status, resp.Header.Get("Content-Type"))
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return http.StatusInternalServerError, err
	}
	// Write to a temp file and rename so a half-written tile is never served.
	tmp, err := os.CreateTemp(filepath.Dir(path), "tmp-*")
	if err != nil {
		return http.StatusInternalServerError, err
	}
	_, err = io.Copy(tmp, io.LimitReader(resp.Body, 10<<20))
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		os.Remove(tmp.Name())
		return http.StatusBadGateway, err
	}
	return http.StatusOK, nil
}

// evictTiles checks the cache size hourly and deletes the oldest tiles once it passes tileCacheLimit.
func evictTiles(cacheDir string) {
	type tile struct {
		path    string
		size    int64
		fetched time.Time
	}
	for {
		var tiles []tile
		var total int64
		filepath.WalkDir(cacheDir, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return nil
			}
			if info, err := entry.Info(); err == nil {
				tiles = append(tiles, tile{path, info.Size(), info.ModTime()})
				total += info.Size()
			}
			return nil
		})
		if total > tileCacheLimit {
			slices.SortFunc(tiles, func(a, b tile) int { return a.fetched.Compare(b.fetched) })
			removed := 0
			for _, t := range tiles {
				if total <= tileCacheLimit/10*9 {
					break
				}
				if os.Remove(t.path) == nil {
					total -= t.size
					removed++
				}
			}
			log.Println("tile cache: removed", removed, "oldest tiles")
		}
		time.Sleep(time.Hour)
	}
}

// saTrail is one South Australian walking trail, kept as ready-to-send GeoJSON with its bounding box.
type saTrail struct {
	west, south, east, north float64
	feature                  json.RawMessage
}

var saTrails atomic.Pointer[[]saTrail]

// fetchSATrails downloads the SA Department for Environment and Water recreation trails
// (published only as a zipped GeoJSON file) and keeps the trails open to walkers.
func fetchSATrails() ([]saTrail, error) {
	req, err := http.NewRequest(http.MethodGet, "https://apps.waterconnect.sa.gov.au/GISDownloads/TOPO_RecreationTrails_geojson.zip", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download status %s", resp.Status)
	}
	archive, err := io.ReadAll(io.LimitReader(resp.Body, 200<<20))
	if err != nil {
		return nil, err
	}
	files, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return nil, err
	}
	i := slices.IndexFunc(files.File, func(f *zip.File) bool { return strings.HasSuffix(f.Name, "_GDA2020.geojson") })
	if i < 0 {
		return nil, errors.New("no GDA2020 geojson in archive")
	}
	file, err := files.File[i].Open()
	if err != nil {
		return nil, err
	}
	defer file.Close()

	var collection struct {
		Features []struct {
			Properties struct{ TRAILNAME, TRAILTYPE, TRAILSTATU string }
			Geometry   struct {
				Type        string
				Coordinates json.RawMessage
			}
		}
	}
	if err := json.NewDecoder(file).Decode(&collection); err != nil {
		return nil, err
	}

	var trails []saTrail
	for _, f := range collection.Features {
		if !strings.Contains(f.Properties.TRAILTYPE, "WALK") || f.Properties.TRAILSTATU != "ACTIVE" {
			continue
		}
		var lines [][][]float64
		if f.Geometry.Type == "LineString" {
			lines = make([][][]float64, 1)
			err = json.Unmarshal(f.Geometry.Coordinates, &lines[0])
		} else {
			err = json.Unmarshal(f.Geometry.Coordinates, &lines)
		}
		if err != nil {
			return nil, err
		}
		trail := saTrail{west: 180, south: 90, east: -180, north: -90}
		for _, line := range lines {
			for j, point := range line {
				if len(point) < 2 {
					return nil, errors.New("trail point without lon,lat")
				}
				// 5 decimals is about 1 m; the source carries 15.
				lon, lat := math.Round(point[0]*1e5)/1e5, math.Round(point[1]*1e5)/1e5
				line[j] = []float64{lon, lat}
				trail.west, trail.east = min(trail.west, lon), max(trail.east, lon)
				trail.south, trail.north = min(trail.south, lat), max(trail.north, lat)
			}
		}
		trail.feature, err = json.Marshal(map[string]any{
			"type":       "Feature",
			"properties": map[string]string{"name": strings.TrimSpace(f.Properties.TRAILNAME)},
			"geometry":   map[string]any{"type": "MultiLineString", "coordinates": lines},
		})
		if err != nil {
			return nil, err
		}
		trails = append(trails, trail)
	}
	if len(trails) == 0 {
		return nil, errors.New("no walking trails in download")
	}
	return trails, nil
}

// saTrailsHandler returns the SA trails touching ?bbox=west,south,east,north as GeoJSON.
func saTrailsHandler(w http.ResponseWriter, r *http.Request) {
	trails := saTrails.Load()
	if trails == nil {
		http.Error(w, "SA trails still loading", http.StatusServiceUnavailable)
		return
	}
	parts := strings.Split(r.URL.Query().Get("bbox"), ",")
	if len(parts) != 4 {
		http.Error(w, "bbox: want west,south,east,north", http.StatusBadRequest)
		return
	}
	west, south, errSW := parsePoint(parts[0] + "," + parts[1])
	east, north, errNE := parsePoint(parts[2] + "," + parts[3])
	if errSW != nil || errNE != nil {
		http.Error(w, "bbox: want west,south,east,north", http.StatusBadRequest)
		return
	}
	var features [][]byte
	for _, trail := range *trails {
		if trail.west <= east && trail.east >= west && trail.south <= north && trail.north >= south {
			features = append(features, trail.feature)
		}
	}
	w.Header().Set("Content-Type", "application/geo+json")
	fmt.Fprint(w, `{"type":"FeatureCollection","features":[`)
	w.Write(bytes.Join(features, []byte(",")))
	fmt.Fprint(w, "]}")
}
