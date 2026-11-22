import { settings } from "../config/settings.js"
import { minimizeLineCrossings } from "./minimizeLineCrossings.js"
import L from "leaflet"
import 'leaflet-polylineoffset'

const MIN_LENGTH_FOR_BADGE = 120    // minimum length of line in px for badge to be displayed
const MAX_CHARS_FOR_ROW = 3 // max length of line name before triggering column format of the badge

function findPathMidpoint(map, points) {    // midpoint at zoom 0
    const projected = points.map(p => map.project(L.latLng(p), 0))  // convert to pixel coordinates
    const segmentLengths = []
    for (let i = 1; i < projected.length; i++) {
        segmentLengths.push(projected[i].distanceTo(projected[i - 1]))
    }
    let length = 0
    for (const l of segmentLengths) {
        length += l
    }

    let remaining = length / 2
    for (let i = 0; i < segmentLengths.length; i++) {
        if (remaining <= segmentLengths[i]) {   // midpoint was crossed
            const segmentProportion = segmentLengths[i] === 0 ? 0 : remaining / segmentLengths[i] // let's not divide by 0 for segments that could render tiny enough to be 0 px
            const segmentStart = projected[i]
            const segmentEnd = projected[i + 1]
            const mid = segmentStart.add(segmentEnd.subtract(segmentStart).multiplyBy(segmentProportion))
            return {
                latlng: map.unproject(mid, 0),  // get real lat lng coordinates
                length: length
            }
        }
        remaining -= segmentLengths[i]
    }
    return null
}

function createBadgeIcon(lines) {
    const useColumn = lines.some(line => line.name.length > MAX_CHARS_FOR_ROW)

    const badge = document.createElement("div") // the full badge holding all line names
    badge.className = useColumn ? "line-badge line-badge-column" : "line-badge"

    lines.forEach(line => {
        const cell = document.createElement("div")  // cells for name of each line
        cell.className = "line-badge-cell"
        cell.textContent = line.name
        cell.style.background = line.color
        badge.appendChild(cell)
    })

    return L.divIcon({
        className: "",
        html: badge,
        iconSize: [0, 0]
    })
}

// this whole method was mostly engineered by AI
function addBadge(layerGroup, points, lines) {
    const marker = L.marker([0, 0], {   // real position is set at addition when midpoint is calculated
        icon: createBadgeIcon(lines),
        interactive: false
    })

    marker.on("add", () => {    // automatically triggered Leaflet event
        const map = marker._map
        const midpoint = findPathMidpoint(map, points)
        if (!midpoint) {
            return
        }
        marker.setLatLng(midpoint.latlng)

        function updateVisibility() {
            const lengthPx = midpoint.length * map.getZoomScale(map.getZoom(), 0)
            marker.getElement().style.display = lengthPx >= MIN_LENGTH_FOR_BADGE ? "" : "none"
        }

        updateVisibility()
        map.on("zoomend", updateVisibility) // automatically triggered Leaflet event
        marker.once("remove", () => map.off("zoomend", updateVisibility))   // automatically triggered Leaflet event
    })

    marker.addTo(layerGroup)
}

const TRIM_MARGIN = 0.5 // proportion of line width to be used as extra gap at trimming
const MIN_ANGLE_FACTOR = 0.25   // minimum angle coefficient (0 - 1) to calculate trim with, so that routes with very small angle aren't trimmed too much
const MAX_CONNECTOR_SHARE = 0.6 // limit to share of the route that can be replaced by connectors, as the route shrinks with zooming out
const CURVE_SEGMENTS = 10   // how many straight segments to build curve from (curve smoothness)

function subtractVectors(a, b) {
    return { x: a.x - b.x, y: a.y - b.y }
}

function addVectors(a, b) {
    return { x: a.x + b.x, y: a.y + b.y }
}

function scaleVector(v, factor) {
    return { x: v.x * factor, y: v.y * factor }
}

function dotProduct(a, b) {
    return a.x * b.x + a.y * b.y
}

function crossProduct(a, b) {   // sign of the cross product determines which way b is turned relative to a
    return a.x * b.y - a.y * b.x
}

function distance(a, b) {
    return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2)
}

function normalizeVector(v) {   // get unit vector
    const length = Math.sqrt(v.x ** 2 + v.y ** 2) || 1 // avoid division by zero
    return { x: v.x / length, y: v.y / length }
}

function rightVector(direction) {   // unit vector pointing 90 degrees to the right of direction
    return { x: -direction.y, y: direction.x }
}

function calculateRouteLength(points) {
    let total = 0
    for (let i = 0; i < points.length - 1; i++) {
        total += distance(points[i], points[i + 1])
    }
    return total
}

function cutRoute(points, fromDistance, toDistance) {    // slices route's polyline, for example cutRoute(points, 10, length - 10) removes 10px from both ends
    const result = []
    let walked = 0
    for (let i = 0; i < points.length - 1; i++) {
        const segmentStart = points[i]
        const segmentEnd = points[i + 1]
        const segmentLength = distance(segmentStart, segmentEnd)
        const segmentFrom = walked
        const segmentTo = walked + segmentLength
        if (segmentTo > fromDistance && segmentFrom < toDistance && segmentLength > 0) {    // overlaps the range we want to cut out
            const startFraction = Math.max(fromDistance - segmentFrom, 0) / segmentLength   // in what portion of this segment (0 - 1) the wanted range begins
            const endFraction = Math.min(toDistance - segmentFrom, segmentLength) / segmentLength   // in what portion it ends
            const direction = subtractVectors(segmentEnd, segmentStart)
            const newStart = addVectors(segmentStart, scaleVector(direction, startFraction))
            const newEnd = addVectors(segmentStart, scaleVector(direction, endFraction))
            if (result.length === 0) result.push(newStart) // only the first used segment needs its start point
            result.push(newEnd)
        }
        walked = segmentTo
    }
    return result
}

function lineOffset(indexInBundle, bundleSize, lineWidth) { // offset within bundle
    const bundleLeftEdge = -(bundleSize * lineWidth) / 2
    return bundleLeftEdge + (indexInBundle + 0.5) * lineWidth
}

function makePort(endPoint, travelDirection, offset, headingToNode) {  // calculate where the connector should attach to line that was cut to honor its offset and store the direction heading to its node
    return {
        position: addVectors(endPoint, scaleVector(rightVector(travelDirection), offset)),
        headingToNode,  // unit vector pointing to station / junction,  basically a direction, but not called that to not be confused with line's direction
    }
}

function bezierCurveMidPoint(portA, portB) {  // to use quadratic bezier curve we need a point between two ports serving the node for the line where headings from these ports meet
    const straightLineMidpoint = scaleVector(addVectors(portA.position, portB.position), 0.5)   // point in the middle of the straight line between the ports

    // connectors heading towards station to meet each other there meet at portA.position + t * portA.headingToNode  =  portB.position + s * portB.headingToNode (this doesn't have to be in the node's center because of lines' offset
    // t and s are unknown parameters, but we can get 2 equations to solve them
    const headingsCrossProduct = crossProduct(portA.headingToNode, portB.headingToNode) // portB.headingToNode.y * portA.headingToNode.x - portB.headingToNode.x * portA.headingToNode.y
    if (Math.abs(headingsCrossProduct) < 0.001) {   // headings towards node run in parallel, therefore we can just use the middle point
        return straightLineMidpoint
    }
    // we move unknown products in equation to one side and get t * portA.headingToNode - s * portB.headingToNode = portB.position - portA.position, then we get right side which we can compute
    const rightSide = subtractVectors(portB.position, portA.position)
    // multiple whole equation by headingB: (t * headingA - s * headingB) * headingB  =  rightSide * headingB
    // => t * (headingA * headingB)  -  s * (headingB * headingB)  =  rightSide * headingB
    // since the cross product headingB * headingB = 0, we get t * (headingA * headingB) = rightSide * headingB and we can compute t
    const t = crossProduct(rightSide, portB.headingToNode) / headingsCrossProduct
    // same principle applies for computing s, where we can get rid of t by headingA * headingA = 0
    const s = crossProduct(rightSide, portA.headingToNode) / headingsCrossProduct
    if (t < 0 || s < 0) {   // because of offsets, the lines can cross behind the ports
        return straightLineMidpoint
    }
    // to find the middle point for the bezier curve where headings meet we go from portA and go towards node by the coefficient t we computed
    const bezierMiddlePoint = addVectors(portA.position, scaleVector(portA.headingToNode, t))
    
    const maxFlexFromMidPoint = distance(portA.position, portB.position)    // don't let the curve flex out too far if lines are coming in with similar heading, reasonable limit is distance of ports
    const currentFlex = subtractVectors(bezierMiddlePoint, straightLineMidpoint)   // vector how far we flexed from the middle between the ports
    const swingLength = Math.sqrt(currentFlex.x ** 2 +  currentFlex.y ** 2)    // distance from that vector
    if (swingLength > maxFlexFromMidPoint) {
        return addVectors(straightLineMidpoint, scaleVector(currentFlex, maxFlexFromMidPoint / swingLength))    // use the maximum allowed flex from straight line mid point in the direction of bezier curve middle point
    }
    return bezierMiddlePoint
}

function segmentateCurve(start, middle, end) {
    const points = []
    for (let i = 0; i <= CURVE_SEGMENTS; i++) {
        const distanceFromStart = i / CURVE_SEGMENTS
        const distanceToEnd = 1 - distanceFromStart
        points.push({
            // quadratic bezier curve equation
            x: distanceToEnd ** 2 * start.x + 2 * distanceToEnd * distanceFromStart * middle.x + distanceFromStart ** 2 * end.x,
            y: distanceToEnd ** 2 * start.y + 2 * distanceToEnd * distanceFromStart * middle.y + distanceFromStart ** 2 * end.y,
        })
    }
    return points
}

function pixelsToLatLngs(map, points) {
    return points.map(p => map.unproject(L.point(p.x, p.y)))
}

function attachRightClickCallback(polyline, routeId, onRouteRightClick) {
    if (!onRouteRightClick) return
    polyline.on("contextmenu", event => {
        L.DomEvent.stopPropagation(event)
        onRouteRightClick(routeId, event.latlng, event.originalEvent.ctrlKey)
    })
}

function routeEndIdentification(routeId, end) {
    return `${routeId}:${end}`
}

function lineEndIdentification(routeId, end, lineId) {
    return `${routeId}:${end}:${lineId}`
}

function endAtNode(route, nodeId) { // return whether station / junction is route's stationA or stationB
    return route.stationA === Number(nodeId) ? "A" : "B"
}

function buildRouteGeometries(routes, orderedLinesPerRoute, stationMap, map) {
    const geometries = {}

    Object.values(routes).forEach(route => {
        const lineIds = orderedLinesPerRoute[route.id]
        if (!lineIds || lineIds.length === 0) {
            return
        }

        const nodeA = stationMap[route.stationA]
        const nodeB = stationMap[route.stationB]

        const latlngs = [nodeA, ...route.points, nodeB].map(p => [p.lat, p.lng])
        const pixels = []
        latlngs.forEach(([lat, lng]) => {
            const projected = map.project(L.latLng(lat, lng))
            const point = { x: projected.x, y: projected.y }
            if (pixels.length === 0 || distance(pixels[pixels.length - 1], point) > 1) {   // if point is too close to previous point, ignore it
                pixels.push(point)
            }
        })
        if (pixels.length < 2) {    // route would be rendered too tiny
            return
        }

        geometries[route.id] = {
            route: route,
            id: route.id,
            latlngs: latlngs,
            pixels: pixels,
            lineIds: lineIds
        }
    })

    return geometries
}

function computeConnections(lines, routes) {    // connection is a specific line arriving to and leaving from specific node on a pair of routes
    const allConnections = []
    for (const line of Object.values(lines)) {
        const directions = Object.values(line.directions)
        if (directions.length === 0) {  // real paths are not known yet
            allConnections.push(...connectByNodes(line, routes))
            continue
        }
        for (const direction of directions) {
            allConnections.push(...connectByPath(line, direction, routes))
        }

        const routesInDirections = new Set(directions.flatMap(d => d.routes || [])) // wrongly set up direction can end up with null as routes if path was not found
        const nonoperationalRoutes = new Set((line.routes).filter(id => !routesInDirections.has(id)))   // routes not used by any direction
        if (nonoperationalRoutes.size > 0) {
            allConnections.push(...connectByNodes(line, routes, nonoperationalRoutes))
        }
    }

    // remove duplicates as multiple directions tend to use the same connection, and skip there-and-back routes
    const uniqueConnections = []
    const alreadyAdded = new Set()
    for (const conn of allConnections) {
        if (conn.routeId1 === conn.routeId2) {  // we can have a direction that goes to a station and then comes back on a same route to continue along its primary path, usually because the station is slightly off the shortest path (often bus stops at train stations in real cities)
            continue
        }
        const sortedRoutes = [conn.routeId1, conn.routeId2].sort((a, b) => a - b).join("|") // deterministic order for the identificator
        const identificator = `${conn.lineId}|${conn.nodeId}|${sortedRoutes}`
        if (!alreadyAdded.has(identificator)) {
            alreadyAdded.add(identificator)
            uniqueConnections.push(conn)
        }
    }

    return uniqueConnections
}

function connectByPath(line, direction, routes) {   // get connections along direction's routes path
    const connections = []
    let currentNode = direction.startStation
    const routeIds = direction.routes || [] // path creation could have failed with null
    for (let i = 0; i < routeIds.length; i++) {
        const route = routes[routeIds[i]]
        if (currentNode !== route.stationA && currentNode !== route.stationB) {   // this direction was messed up by user and couldn't fix itself
            console.log(`Direction ${direction.name} is broken`)    // TODO probably not the best place to check for this for the first time
            break
        }
        if (i > 0) {    // from second route on we go from node shared with the previous route
            connections.push({
                lineId: line.id,
                nodeId: currentNode,
                routeId1: routeIds[i - 1],
                routeId2: routeIds[i]
            })
        }
        currentNode = currentNode === route.stationA ? route.stationB : route.stationA
    }

    return connections
}

function connectByNodes(line, routes, onlyRoutes = null) {
    const connections = []
    const routesAtNode = {}
    for (const routeId of (line.routes)) {
        const route = routes[routeId]
        for (const nodeId of [route.stationA, route.stationB]) {
            if (!routesAtNode[nodeId]) {
                routesAtNode[nodeId] = []
            }
            routesAtNode[nodeId].push(routeId)
        }
    }

    for (const [nodeId, routeIds] of Object.entries(routesAtNode)) {
        for (let i = 0; i < routeIds.length; i++) {
            for (let j = i + 1; j < routeIds.length; j++) {
                if (!onlyRoutes || onlyRoutes.has(routeIds[i]) || onlyRoutes.has(routeIds[j])) {    // we use node-based connections for all routes (because directions were not set up yet) or this route is among ones without direction
                    connections.push({
                        lineId: line.id,
                        nodeId: nodeId,
                        routeId1: routeIds[i],
                        routeId2: routeIds[j]
                    })
                }
            }
        }
    }

    return connections
}

function findContinuingLineEnds(connections, routes) {  // ends of lines that will use connector because they have other end of line on another route to connect to
    const continuing = new Set()
    connections.forEach(({ lineId, nodeId, routeId1, routeId2 }) => {
        continuing.add(lineEndIdentification(routeId1, endAtNode(routes[routeId1], nodeId), lineId))
        continuing.add(lineEndIdentification(routeId2, endAtNode(routes[routeId2], nodeId), lineId))
    })
    return continuing
}

function groupRouteEndsByNode(geometries, lineWidth) {
    const routeEndsByNode = {}
    
    function addRouteEnd(nodeId, routeEnd) {
        if (!routeEndsByNode[nodeId]) {
            routeEndsByNode[nodeId] = []
        }
        routeEndsByNode[nodeId].push(routeEnd)
    }

    Object.values(geometries).forEach(geometry => {
        const { pixels, route, id } = geometry
        const last = pixels.length - 1
        const halfWidth = (geometry.lineIds.length * lineWidth) / 2 // half of the bundle's total width
        addRouteEnd(route.stationA, {
            routeId: id,
            end: "A",
            identification: routeEndIdentification(id, "A"),
            heading: normalizeVector(subtractVectors(pixels[1], pixels[0])),  // heading from the node along the route
            halfWidth,
        })
        addRouteEnd(route.stationB, {
            routeId: id,
            end: "B",
            identification: routeEndIdentification(id, "B"),
            heading: normalizeVector(subtractVectors(pixels[last - 1], pixels[last])),    // heading from the node along the route
            halfWidth,
        })
    })

    return routeEndsByNode
}

function computeNonBranchingNodes(routeEndsByNode, geometries, connections, lineWidth) {
    const nonbranchingNodes = new Set()
    Object.entries(routeEndsByNode).forEach(([nodeId, routeEnds]) => {
        if (routeEnds.length !== 2) {   // branching node
            return
        }
        const [end1, end2] = routeEnds
        if (end1.routeId === end2.routeId) {    // route going to node and back
            return
        }
        const bundle1 = geometries[end1.routeId].lineIds
        const bundle2 = geometries[end2.routeId].lineIds
        if (bundle1.length !== bundle2.length) {    // some line(s) start or end in this station (or even junction if data is messed up)
            return
        }

        const routeOrientationCompensation = end1.end === end2.end ? -1 : 1 // if both routes have stationA in node or both have stationB in node, they have opposite bundle ordering because they have opposite orientation
        const everyLinePreservesOffset = bundle1.every((lineId, index1) => {    // check all
            const index2 = bundle2.findIndex(lineInSecondBundle => lineInSecondBundle === lineId)
            if (index2 < 0) {   // same amount of ingoing and outgoing lines but they are not the same - some lines start or end in this station (or even junction if data is messed up)
                return false
            }
            const offsetInBundle1 = lineOffset(index1, bundle1.length, lineWidth)
            const offsetInBundle2 = lineOffset(index2, bundle2.length, lineWidth) * routeOrientationCompensation
            return Math.abs(offsetInBundle1 - offsetInBundle2) < 0.01   // tolerance for imprecision
        })
        if (everyLinePreservesOffset) {
            nonbranchingNodes.add(nodeId)
        }
    })

    return nonbranchingNodes
}

function calculateBundleSeparationDistance(routeEnd, otherRouteEnd) {    // 2 bundles going from same node separate (stop overlapping) when distance of their center lines becomes bigger than sum of their widths and we can calculate this distance from that
    const cosinus = Math.max(-1, Math.min(1, dotProduct(routeEnd.heading, otherRouteEnd.heading)))   // dot product of 2 vectors is cosinus, we also have to trim it to range because of computer imprecision which can crash acos bellow with a value like 1.0000000000002
    const angle = Math.acos(cosinus)
    // sinus of their angle tells us their separation rate (in proportion to their distance)
    const separationRate = Math.max(Math.sin(Math.min(angle, Math.PI / 2)), MIN_ANGLE_FACTOR)  // we cap angle at 90 degrees and do not allow it to be too small because trimming bundle 2 far causes visual issues
    return (routeEnd.halfWidth + otherRouteEnd.halfWidth) / separationRate
}

function computeTrimDistances(routeEndsByNode, lineWidth) { // how far should the connector start so that any overlap of bundles is avoided (in pixels)
    const trims = {}
    Object.values(routeEndsByNode).forEach(routeEnds => {
        if (routeEnds.length < 2) { // dead end node
            return
        }
        routeEnds.forEach(routeEnd => {
            let worstOverlap = 0
            routeEnds.forEach(otherEnd => {
                if (otherEnd === routeEnd) {
                    return
                }
                const bundleSeparationDistance = calculateBundleSeparationDistance(routeEnd, otherEnd)
                if (bundleSeparationDistance > worstOverlap) {
                    worstOverlap = bundleSeparationDistance
                }
            })
            trims[routeEnd.identification] = worstOverlap + lineWidth * TRIM_MARGIN // if we perform trim a little bit farther like this (lineWidth * TRIM_MARGIN), the bezier curves of connectors do not overlap with each other at their sides so much - the curving bundles look healthier
        })
    })
    return trims
}

function limitTrims(trimA, trimB, routeLength) {    // do not allow the most of the route to be trimmed and just replaced by connectors
    const maxTrimmable = routeLength * MAX_CONNECTOR_SHARE
    if (trimA + trimB <= maxTrimmable) {
        return [trimA, trimB]
    }
    const reduction = maxTrimmable / (trimA + trimB)
    return [trimA * reduction, trimB * reduction]
}

function renderMultilines(layerGroup, map, lines, lineWidth, onRouteRightClick, geometries, trims, continuingLineEnds) { // render bundle parts without connectors (already trimmed parts)
    const ports = {}
    const sortedRouteGeometries = Object.values(geometries).sort((a, b) => a.lineIds.length - b.lineIds.length)    // bundles with less lines are rendered first, so that wider bundles end up on top for better visual result (also better artifact hiding, but maybe not that relevant with newer changes)
    sortedRouteGeometries.forEach(geometry => {
        const routeLength = calculateRouteLength(geometry.pixels)
        const [trimA, trimB] = limitTrims(
            trims[routeEndIdentification(geometry.id, "A")] || 0,   // some route ends didn't need trim
            trims[routeEndIdentification(geometry.id, "B")] || 0,   // some route ends didn't need trim
            routeLength
        )

        geometry.lineIds.forEach((lineId, indexInBundle) => {
            const line = lines[lineId]
            renderLine(
                layerGroup,
                map,
                lineWidth,
                onRouteRightClick,
                geometry,
                line,
                lineOffset(indexInBundle, geometry.lineIds.length, lineWidth),
                routeLength,
                trimA,
                trimB,
                continuingLineEnds.has(lineEndIdentification(geometry.id, "A", lineId)),
                continuingLineEnds.has(lineEndIdentification(geometry.id, "B", lineId)),
                ports
            )
        })

        addBadge(layerGroup, geometry.latlngs, geometry.lineIds.map(id => lines[id]))
    })

    return ports    // ports get filled out here by individual lines when they are rendered
}

function renderLine(layerGroup, map, lineWidth, onRouteRightClick, geometry, line, offset, routeLength, trimA, trimB, continuingPastA, continuingPastB, ports) {
    const cutFrom = continuingPastA ? trimA : 0
    const cutTo = routeLength - (continuingPastB ? trimB : 0)
    const points = cutRoute(geometry.pixels, cutFrom, cutTo)
    if (points.length < 2) {    // if route is too short, some of its point might have been left out at geometry building
        return
    }
    const last = points.length - 1
    if (continuingPastA) {  // use connector only if there is other route to connect to
        const heading = normalizeVector(subtractVectors(points[1], points[0]))
        ports[lineEndIdentification(geometry.id, "A", line.id)] = makePort(points[0], heading, offset, scaleVector(heading, -1)) // for heading back to stationA we need to go back (in opposite direction)
    }
    if (continuingPastB) {  // use connector only if there is other route to connect to
        const heading = normalizeVector(subtractVectors(points[last], points[last - 1]))
        ports[lineEndIdentification(geometry.id, "B", line.id)] = makePort(points[last], heading, offset, heading)
    }

    const polyline = L.polyline(pixelsToLatLngs(map, points), {
        color: line.color,
        weight: lineWidth,
        offset, 
        lineCap: "round",
        lineJoin: "round",
    })
    attachRightClickCallback(polyline, geometry.route.id, onRouteRightClick)
    polyline.addTo(layerGroup)
}

function renderConnectors(layerGroup, map, lines, lineWidth, onRouteRightClick, connections, routes, ports) {
    connections.forEach(({ lineId, nodeId, routeId1, routeId2 }) => {
        const line = lines[lineId]
        const portOnRoute1 = ports[lineEndIdentification(routeId1, endAtNode(routes[routeId1], nodeId), lineId)]
        const portOnRoute2 = ports[lineEndIdentification(routeId2, endAtNode(routes[routeId2], nodeId), lineId)]
        if (!portOnRoute1 || !portOnRoute2) {
            return
        }
        const middle = bezierCurveMidPoint(portOnRoute1, portOnRoute2)
        const curvePoints = segmentateCurve(portOnRoute1.position, middle, portOnRoute2.position)

        const polyline = L.polyline(pixelsToLatLngs(map, curvePoints), {
            color: line.color,
            weight: lineWidth,
            lineCap: "round",
            lineJoin: "round",
        })
        attachRightClickCallback(polyline, routeId1, onRouteRightClick) // reported as the incoming route
        polyline.addTo(layerGroup)
    })
}

export function renderLines(layerGroup, lines, routes, stations, junctions, onRouteRightClick = null, scale = 1, map = layerGroup._map) {
    layerGroup.clearLayers()
    if (!map) {
        return
    }

    const lineWidth = settings.line.width * scale
    const stationMap = { ...stations, ...junctions }

    const orderedLinesPerRoute = minimizeLineCrossings(stations, junctions, routes, lines)  // optimized line orderings left to right in a bundle in direction from stationA to stationB
    const routeGeometries = buildRouteGeometries(routes, orderedLinesPerRoute, stationMap, map)  // in pixels

    const routeEndsByNode = groupRouteEndsByNode(routeGeometries, lineWidth)
    const allConnections = computeConnections(lines, routes)
    const nonbranchingNodes = computeNonBranchingNodes(routeEndsByNode, routeGeometries, allConnections, lineWidth)
    const connections = allConnections.filter(connection => !nonbranchingNodes.has(connection.nodeId))
    const continuingLineEnds = findContinuingLineEnds(connections, routes)

    const trims = computeTrimDistances(routeEndsByNode, lineWidth)

    // render main parts of routes that remain after parts for connectors were cut and get back ports where connectors start
    const ports = renderMultilines(layerGroup, map, lines, lineWidth, onRouteRightClick, routeGeometries, trims, continuingLineEnds)
    renderConnectors(layerGroup, map, lines, lineWidth, onRouteRightClick, connections, routes, ports)
}
