#!/bin/sh
# Downloads BRouter routing data for Australia (about 145 MB) into ./segments4.
# Files are 5x5 degree squares named by south-west corner; squares that are
# all ocean do not exist upstream and are skipped. Re-run to refresh (upstream
# rebuilds weekly from OpenStreetMap).
set -eu
cd "$(dirname "$0")"
mkdir -p segments4
for lon in 110 115 120 125 130 135 140 145 150; do
	for lat in 15 20 25 30 35 40 45; do
		file="E${lon}_S${lat}.rd5"
		if curl -fsS -o "segments4/$file.part" "https://brouter.de/brouter/segments4/$file"; then
			mv "segments4/$file.part" "segments4/$file"
			echo "ok   $file"
		else
			rm -f "segments4/$file.part"
			echo "skip $file"
		fi
	done
done
