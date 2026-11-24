import { renderStationDot } from "./renderStationDot"
import { measureStationLabel, getLabelPlacementCandidates, renderStationLabel } from "./renderStationLabel"
import RBush from "rbush"
import {settings} from "../config/settings.js"

const VIEWPORT_PADDING = 100
const LABEL_MARGIN_X = 1    // in pixels
const LABEL_MARGIN_Y = 0    // in pixels
const LINE_COST = 10

function buildStationDotsRTree(stations, scale) {
    const radius = (settings.stationDot.radius + 1) * scale
    const stationsData = stations.map(({ station, point }) => ({
        minX: point.x - radius,
        minY: point.y - radius,
        maxX: point.x + radius,
        maxY: point.y + radius,
        stationId: station.id // so a label can ignore the dot of its own station
    }))
    const tree = new RBush()
    tree.load(stationsData)
    return tree
}

function buildLinesRTree(map, lineLayerGroup) { // R-tree with one entry per polyline segment
    const segments = []
    lineLayerGroup.eachLayer(line => {  // eachLayer iterates through layer group's direct children, so polylines in our case
        const halfWidth = settings.line.width / 2
        for (const part of line._parts ?? []) { // _parts is Leaflet's private list of the polyline's lists points as they are rendered on screen - each list per continuous displayed piece of polyline, so on map move polyline has 2 arrays of points in _parts
            const points = part.map(p => map.layerPointToContainerPoint(p)) // they are relative to the map pane so we convert them to the same viewport relative pixels a stations
            for (let i = 1; i < points.length; i++) {
                const segmentStart = points[i - 1]
                const segmentEnd = points[i]
                segments.push({ // bounding box of the segment
                    minX: Math.min(segmentStart.x, segmentEnd.x) - halfWidth,
                    minY: Math.min(segmentStart.y, segmentEnd.y) - halfWidth,
                    maxX: Math.max(segmentStart.x, segmentEnd.x) + halfWidth,
                    maxY: Math.max(segmentStart.y, segmentEnd.y) + halfWidth,
                    segmentStart, segmentEnd, halfWidth, line   // extra data used for the more precise check later
                })
            }
        }
    })
    const tree = new RBush()
    tree.load(segments)
    return tree
}

function checkVisibility(point, viewportSize) {
    return point.x >= -VIEWPORT_PADDING && point.x <= viewportSize.x + VIEWPORT_PADDING &&
        point.y >= -VIEWPORT_PADDING && point.y <= viewportSize.y + VIEWPORT_PADDING
}

function detectCollisionWithOtherDot(dotsTree, box, ownStationId) {
    return dotsTree.search(box).some(dot => dot.stationId !== ownStationId)
}

function detectCollisionWithLineSegment(segmentStart, segmentEnd, box) { // Liang-Barsky Line Clipping algorithm
    const dx = segmentEnd.x - segmentStart.x
    const dy = segmentEnd.y - segmentStart.y
    const p = [-dx, dx, -dy, dy]
    const q = [segmentStart.x - box.minX, box.maxX - segmentStart.x, segmentStart.y - box.minY, box.maxY - segmentStart.y]
    let t0 = 0 // latest moment we cross into the rectangle
    let t1 = 1 // earliest moment we cross out of it

    for (let i = 0; i < 4; i++) {
        if (p[i] === 0) {   // segment is parallel to this borer
            if (q[i] < 0)  {    // it is always outside
                return false
            }
        } else {
            const t = q[i] / p[i]
            if (p[i] < 0) {
                t0 = Math.max(t0, t)
            }
            else t1 = Math.min(t1, t)
        }
    }
    return t0 <= t1
}

function countLinesHit(linesTree, labelBox) {
    const hitLines = new Set()  // we count each line hit once, not once per its segment
    for (const segment of linesTree.search(labelBox)) { // segment bounding box filter
        if (hitLines.has(segment.line)) {   // line already counted as hit
            continue
        }

        const labelBoxSupplemented = {  // we no longer check with segment's bounding box so we add half of line's width again, however not to line's coordinates but to label's bounding box, because it's simpler and result is the same
            minX: labelBox.minX - segment.halfWidth,
            minY: labelBox.minY - segment.halfWidth,
            maxX: labelBox.maxX + segment.halfWidth,
            maxY: labelBox.maxY + segment.halfWidth
        }
        if (detectCollisionWithLineSegment(segment.segmentStart, segment.segmentEnd, labelBoxSupplemented)) {
            hitLines.add(segment.line)
        }
    }
    return hitLines.size
}

export function renderStations(map, stationLayerGroup, lineLayerGroup, stations, onStationRightClick = null, scale = 1) {
    stationLayerGroup?.clearLayers()
    const stationList = Object.values(stations ?? {})
    stationList.forEach(station => {
        renderStationDot(station, onStationRightClick, scale).addTo(stationLayerGroup)
    })
    const stationsProjected = stationList.map(station => ({
        station: station,
        point: map.latLngToContainerPoint([station.lat, station.lng])   // convert to pixels from top-left of viewport (now we render only station labels within viewport so this is better suited than map.project)
    }))
    const dotsTree = buildStationDotsRTree(stationsProjected, scale)    // R-tree for station dot bounding rectangle collision lookup
    const linesTree = buildLinesRTree(map, lineLayerGroup)  // R-tree for line segment bounding rectangle collision lookup
    const placedLabelTree = new RBush() // R-tree for labels where we will place labels' bounding rectangles one by one and look for collisions with already placed ones

    const visibleStations = stationsProjected.filter(s => checkVisibility(s.point, map.getSize()))  // map.getSize() returns size of currently displayed container in pixels, we only want to render visible labels
    const labelData = visibleStations.map(s => {
            const measurement = measureStationLabel(map, s.station, scale)
            const labelPlacementCandidates = getLabelPlacementCandidates(measurement.width, measurement.height, scale)
            const candidates = labelPlacementCandidates.map(candidate => ({
                ...candidate,
                box: {  // add actual bounding box of the label if placed next to station like this candidate
                    minX: s.point.x + candidate.x - LABEL_MARGIN_X * scale,
                    minY: s.point.y + candidate.y - LABEL_MARGIN_Y * scale,
                    maxX: s.point.x + candidate.x + measurement.width + LABEL_MARGIN_X * scale,
                    maxY: s.point.y + candidate.y + candidate.height + LABEL_MARGIN_Y * scale
                }
            }))
            return {
                station: s.station,
                html: measurement.html,
                candidates: candidates
            }
        })

    labelData.forEach(label => {    // we only count collisions with dots because avoiding those is bigger priority than avoiding lines, and we don't know label placements yet
        label.freeCount = label.candidates.filter(
            candidate => !detectCollisionWithOtherDot(dotsTree, candidate.box, label.station.id)
        ).length
    })
    labelData.sort((a, b) => a.freeCount - b.freeCount)

    for (const label of labelData) {    // place labels one by one
        let best = null
        for (let i = 0; i < 8; i++) {
            const candidate = label.candidates[i]
            if (detectCollisionWithOtherDot(dotsTree, candidate.box, label.station.id)  // overlapping another dot or label is not allowed - label is not rendered
                || placedLabelTree.collides(candidate.box)) {   // collides is rbush's collision detection function
                continue
            }
            const cost = countLinesHit(linesTree, candidate.box) * LINE_COST + i    // placements are ordered by preference so i-th placement has extra cost of i
            if (!best || cost < best.cost) {
                best = { candidate, cost }
            }
        }

        if (!best) {    // no allowed position - label is not rendered
            continue
        }

        placedLabelTree.insert(best.candidate.box)
        renderStationLabel(label.station, label.html, best.candidate).addTo(stationLayerGroup)
    }
}
