#!/bin/sh
# Mac-side checks that need no Xcode and no phone. Run from the ios folder:
#   sh Tests/run.sh [relay-host:port]
set -e
cd "$(dirname "$0")/.."
OUT="${TMPDIR:-/tmp}/viron-sense-test"

echo "Type-check of the app sources (ARSensor.swift and AlertOutput.swift need Xcode, so stand-ins are used)"
swiftc -typecheck -parse-as-library -swift-version 5 \
  VironSense/SenseFrame.swift VironSense/DepthAnalyzer.swift VironSense/FeedClient.swift \
  VironSense/GlassesImage.swift VironSense/ObjectFinder.swift VironSense/ObjectTracker.swift VironSense/HazardAlert.swift VironSense/EventLog.swift VironSense/SignReader.swift VironSense/SenseModel.swift VironSense/ContentView.swift VironSense/VironSenseApp.swift \
  Tests/ARSensorStub.swift
echo "  ok"

echo "Depth analyzer on synthetic scenes"
swiftc -O -swift-version 5 -o "$OUT" \
  VironSense/SenseFrame.swift VironSense/DepthAnalyzer.swift VironSense/FeedClient.swift \
  VironSense/GlassesImage.swift VironSense/ObjectFinder.swift VironSense/ObjectTracker.swift VironSense/HazardAlert.swift VironSense/EventLog.swift VironSense/SignReader.swift Tests/main.swift
"$OUT" "$@"
