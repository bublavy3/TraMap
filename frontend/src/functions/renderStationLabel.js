import L from "leaflet"
import { settings } from "../config/settings.js"

const MAX_LABEL_LINE_LENGTH = 15
const DOT_LABEL_GAP = 1 // empty space between the dot's outer edge and the label
const LABEL_TRIM_Y = 3
let measurer = null // invisible element where we always insert text to measure its real rendered size
const measurements = new Map()  // we will store every text measurement to not need calculating them with every map move

function wrapStationName(name) {
    const words = name.split(" ")
    const textLines = []
    let textLine = ""
    for (const word of words) {
        const candidate = textLine ? `${textLine} ${word}` : word
        if (textLine && candidate.length > MAX_LABEL_LINE_LENGTH) {
            textLines.push(textLine)
            textLine = word
        } else {
            textLine = candidate
        }
    }
    if (textLine) {
        textLines.push(textLine)
    }
    return textLines
}

export function measureStationLabel(map, station, scale = 1) {  // real browser size
    const html = wrapStationName(station.name).join("<br>")
    const measurementIdentificator = `${station.name}|${scale}` // the same name at the same scale will have the same size
    if (!measurements.has(measurementIdentificator)) {
        const container = map.getContainer()
        if (!measurer || measurer.parentNode !== container) {   // when changing to another project in Viewer or Creator, container with measurer is lost so we need to recreate it
            measurer = document.createElement("div")
            measurer.className = "station-label"
            measurer.style.cssText = "position:absolute; left:0; top:0; visibility:hidden; width:max-content; pointer-events:none;"
            container.appendChild(measurer)
        }
        measurer.innerHTML = html // insert label text
        measurements.set(measurementIdentificator, { width: measurer.offsetWidth, height: measurer.offsetHeight })
        return { html, width: measurer.offsetWidth, height: measurer.offsetHeight }
    } else {
        const measurement = measurements.get(measurementIdentificator)
        return { html: html, width: measurement.width, height: measurement.height }
    }
}

export function getLabelPlacementCandidates(width, fullHeight, scale = 1) {
    const trim = LABEL_TRIM_Y * scale
    const height = fullHeight - 2 * trim    // we trim the height a bit so that label can get closer to dot as there is usually gap left by letter not tall enough or not having a leg (like p or g has)
    const gap = (settings.stationDot.radius + 1 + DOT_LABEL_GAP)  * scale   // the + 1 is for dot's outline
    const gapForDiagonal = gap * 0.7  // so that gap is the diagonal distance
    return [    // label positionings ordered by preference
        { x: gap, y: -height / 2, textAlign: "left", height, trim }, // right
        { x: -gap - width, y: -height / 2, textAlign: "right", height, trim }, // left
        { x: gapForDiagonal, y: gapForDiagonal, textAlign: "left", height, trim }, // bottom-right
        { x: -gapForDiagonal - width, y: gapForDiagonal, textAlign: "right", height, trim }, // bottom-left
        { x: gapForDiagonal, y: -gapForDiagonal - height, textAlign: "left", height, trim }, // top-right
        { x: -gapForDiagonal - width, y: -gapForDiagonal - height, textAlign: "right", height, trim }, // top-left
        { x: -width / 2, y: gap, textAlign: "center", height, trim }, // bottom
        { x: -width / 2, y: -gap - height, textAlign: "center", height, trim }  // top
    ]
}

export function renderStationLabel(station, html, candidate) {
    const fullHtml = `<div style="left:${candidate.x}px; top:${candidate.y - candidate.trim}px; text-align:${candidate.textAlign};">${html}</div>`
    return L.marker([station.lat, station.lng], {
        icon: L.divIcon({
            className: "station-label",
            html: fullHtml,
            iconSize: [0, 0],
            iconAnchor: [0, 0]
        })
    })
}