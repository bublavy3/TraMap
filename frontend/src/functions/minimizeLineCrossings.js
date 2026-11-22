const MAX_BUNDLE_SIZE = 12  // bigger bundles are not solved (keep original order) as the part of algorithm has O(2^n) complexity
const MAX_PASSES = 10   // maximum of passes attempting to improve optimization
const TERMINUS_PENALTY = 0.001  // cost to reflect that lines terminating in node are preferred to stay on outer side of bundle
const STABILIZER = 0.00000001 // costs are floats so ensure imprecision doesn't cause unnecessary reshuffling
const OVERRULE_PENALTY = 0.000001 // additional penalty for going against line pair's decided choice so that they are not reshuffled unnecessarily when equally costly orderings are considered

// based on LOOM algorithm by Bast, Brosi, Storandt, which was originally in C++ but we don't use the heavy ILP as we already know the line routing
export function minimizeLineCrossings(stations, junctions, routes, lines) {
    const nodes = { ...stations, ...junctions }
    const linesOnRoutes = prepareLinesOnRoutes(routes, lines)  // sorted by id
    const { chains, joiningStations } = buildChains(routes, linesOnRoutes)

    const network = {
        routes: routes,
        linesOnRoutes: linesOnRoutes,
        joiningStations: joiningStations,
        connections: buildConnections(routes, lines),
        headings: computeHeadings(routes, nodes),
        orders: {},
    }

    const bundles = []
    for (const chain of chains) {
        const lineIds = linesOnRoutes[chain.routeIds[0]]    // lines are same across all the chain's routes so just take ones from the first route
        if (lineIds.length > MAX_BUNDLE_SIZE) {
            console.log("Too many lines on route for computing the best ordering!")
            storeChainOrder(chain, lineIds, network)
        }
        else if (lineIds.length === 1) {    // just one line - a trivial case
            storeChainOrder(chain, lineIds, network)
        } else {    // bundle to be ordered
            bundles.push(chain)
        }
    }

    bundles.sort((a, b) =>  // we want to order bundles from the largest as they are hardest to solve and smaller ones have easier time adapting
            linesOnRoutes[b.routeIds[0]].length - linesOnRoutes[a.routeIds[0]].length ||
            a.routeIds[0] - b.routeIds[0]   // for predictability sort by route id if number of lines is the same in both bundles
    )

    for (const chain of bundles) {
        chain.terminusPenalty = computeTerminusPenalties(chain, linesOnRoutes[chain.routeIds[0]], network)
    }
    buildStartingOrders(bundles, network)

    for (let pass = 0; pass < MAX_PASSES; pass++) { // we will try to refine previously computed orders because they are not guaranteed to be optimal (and many cases exist when they are not, they are just a good starting point)
        let somethingChanged = false    // we will detect if there was still anything we actually optimized with this pass
        for (const chain of bundles) {
            if (optimizeChain(chain, network)) {
                somethingChanged = true
            }
        }
        if (!somethingChanged) {    // nothing we can improve anymore
            break
        }
    }

    return network.orders // { [routeId]: [first lineId, second lineId, ...] } ordered left to right from stationA to stationB
}

function prepareLinesOnRoutes(routes, lines) {
    const linesOnRoutes = {}
    for (const line of Object.values(lines)) {
        for (const routeId of line.routes) {
            if (!linesOnRoutes[routeId]) {
                linesOnRoutes[routeId] = []
            }
            linesOnRoutes[routeId].push(line.id)
        }
    }
    Object.values(linesOnRoutes).forEach(lineIds => lineIds.sort((a, b) => a - b))  // sorted so that in case of fallback to id order, order is shared (and not determined by when the route was added to which line)
    return linesOnRoutes
}

function buildChains(routes, linesOnRoutes) {   // chains of routes that share the same line bundle and don't interact with other lines along the way can be treated with one ordering
    const routeIds = Object.keys(linesOnRoutes).map(Number)  // routes that have lines, Object.keys() always returns strings so get back numbers
    const routesAtStation = new Map()
    for (const routeId of routeIds) {
        for (const stationId of [routes[routeId].stationA, routes[routeId].stationB]) {
            if (!routesAtStation.has(stationId)) {
                routesAtStation.set(stationId, [])
            }
            routesAtStation.get(stationId).push(routeId)
        }
    }

    const joiningStations = new Set()   // stations that just join routes in one chain and are not relevant for reordering
    const links = {}
    for (const [stationId, routeIds] of routesAtStation) {
        if (routeIds.length !== 2) {    // other route connects here or dead end
            continue
        }
        const lines1 = linesOnRoutes[routeIds[0]]
        const lines2 = linesOnRoutes[routeIds[1]]
        if (lines1.length !== lines2.length || !lines1.every((lineId, index) => lineId === lines2[index])) {    // bundle entering and leaving the station is not the same
            continue
        }
        joiningStations.add(stationId)
        
        const routeOrientationCompensation = routes[routeIds[0]].stationA === routes[routeIds[1]].stationA  // routes are like <--.--> or -->.<--
        if (!links[routeIds[0]]) {
            links[routeIds[0]] = []
        }
        links[routeIds[0]].push({
            otherRouteId: routeIds[1],
            routeOrientationCompensation: routeOrientationCompensation
        })
        if (!links[routeIds[1]]) {
            links[routeIds[1]] = []
        }
        links[routeIds[1]].push({
            otherRouteId: routeIds[0],
            routeOrientationCompensation: routeOrientationCompensation
        })
    }

    const chains = []
    const visited = new Set()
    for (const routeId of routeIds) {
        if (visited.has(routeId)) {
            continue
        }
        const chain = { 
            routeIds: [], 
            reverseOrientation: {   // save for the route whether it's stationA->stationB orientation runs against the direction chain is walked in
                [routeId]: false    // first route is considered a reference route for the direction chain is walked in
            } 
        }
        visited.add(routeId)

        const stack = [routeId]
        while (stack.length > 0) {  // BFS through connected routes
            const currentId = stack.pop()
            chain.routeIds.push(currentId)

            for (const { otherRouteId, routeOrientationCompensation } of links[currentId] || []) {  // not every route used by some line is in chain, so not every is in links
                if (visited.has(otherRouteId)) {
                    continue
                }
                visited.add(otherRouteId)
                chain.reverseOrientation[otherRouteId] = chain.reverseOrientation[currentId] !== routeOrientationCompensation   // check if reversals cancel out
                stack.push(otherRouteId)
            }
        }
        chains.push(chain)
    }

    return { chains, joiningStations }
}

function buildConnections(routes, lines) {  // connection is 1 line operated through 1 station on 2 routes (going in and out)
    const connections = {}

    function connect2Routes(stationId, lineId, routeA, routeB) {
        for (const [from, to] of [[routeA, routeB], [routeB, routeA]]) {
            const connectionIdentificator = `${stationId}:${from}:${lineId}`
            if (!connections[connectionIdentificator]) {
                connections[connectionIdentificator] = []
            }
            if (!connections[connectionIdentificator].includes(to)) {   // other direction could have already specified this connection, usually happening in lines with more than 2 directions
                connections[connectionIdentificator].push(to)
            }
        }
    }

    for (const line of Object.values(lines)) {
        const directions = Object.values(line.directions)
        if (directions.length === 0) {  // line has no directions filled out yet
            const routesAtStation = {}
            for (const routeId of line.routes) {
                const route = routes[routeId]
                if (!routesAtStation[route.stationA]) {
                    routesAtStation[route.stationA] = []
                }
                routesAtStation[route.stationA].push(routeId)
                if (!routesAtStation[route.stationB]) {
                    routesAtStation[route.stationB] = []
                }
                routesAtStation[route.stationB].push(routeId)
            }
            for (const [stationId, routeIds] of Object.entries(routesAtStation)) {
                for (let i = 0; i < routeIds.length; i++) {
                    for (let j = i + 1; j < routeIds.length; j++) {
                        connect2Routes(stationId, line.id, routeIds[i], routeIds[j])
                    }
                }
            }
            continue // end of case when direction are not filled out for the line
        }

        for (const direction of directions) {   // line has directions filled out
            const routeIds = direction.routes || []     // can be null if path creation failed
            let station = direction.startStation
            for (let i = 0; i < routeIds.length - 1; i++) {
                const route = routes[routeIds[i]]
                const nextRoute = routes[routeIds[i + 1]]
                station = route.stationA === station ? route.stationB : route.stationA
                if (nextRoute.stationA !== station && nextRoute.stationB !== station) {
                    console.log("Direction not continuous!")    // TODO verify somewhere else I guess
                    break
                }
                connect2Routes(station, line.id, route.id, nextRoute.id)
            }
        }
    }
    return connections
}

function calculateAngle(from, to) {
    const dx = (to.lng - from.lng) * Math.cos((from.lat * Math.PI) / 180) // horizontal distance must be scaled based on how far we are from equator (latitude is an angle between equator - earth centre - position, so just use cosinus)
    const dy = to.lat - from.lat
    return Math.atan2(dy, dx)   // just normal arcus tangens
}

function computeHeadings(routes, nodes) { // headings with which routes leave stations
    const headings = {}
    for (const route of Object.values(routes)) {
        const nodeA = nodes[route.stationA]
        const nodeB = nodes[route.stationB]
        const points = route.points
        const firstPoint = points.length > 0 ? points[0] : nodeB
        const lastPoint = points.length > 0 ? points[points.length - 1] : nodeA
        headings[route.id] = {
            [route.stationA]: calculateAngle(nodeA, firstPoint),
            [route.stationB]: calculateAngle(nodeB, lastPoint),
        }
    }
    return headings
}

function storeChainOrder(chain, order, network) {
    for (const routeId of chain.routeIds) {
        network.orders[routeId] = chain.reverseOrientation[routeId] ? [...order].reverse() : [...order] // order is already an array but we want to copy it, not to use the referenced one
    }
}

function computeTerminusPenalties(chain, lineIds, network) {
    const terminusPenalty = new Array(lineIds.length).fill(0)
    for (const routeId of chain.routeIds) {
        const route = network.routes[routeId]
        for (const stationId of [route.stationA, route.stationB]) {
            if (network.joiningStations.has(stationId)) {
                continue
            }

            const exits = lineIds.map((lineId) => network.connections[`${stationId}:${routeId}:${lineId}`] ?? [])
            lineIds.forEach((lineId, i) => {
                if (exits[i].length === 0) {    // line terminates in this node
                    terminusPenalty[i] += TERMINUS_PENALTY
                }
            })
        }
    }
    return terminusPenalty
}

function orderCost(order, priceTable, terminusPenalty) {
    const n = order.length
    let cost = 0
    for (let i = 0; i < n; i++) {
        cost += terminusPenalty[order[i]] * Math.min(i, n - 1 - i)  // penalty for every line that separates this line from being on the outer side of the bundle if it terminates at the end of this chain
        for (let j = i + 1; j < n; j++) {
            cost += priceTable[order[i]][order[j]]  // cost of line i being left of line j
        }
    }
    return cost
}

function optimizeChain(chain, network) {    // find best order of the chain based on current orders of its neighbours
    const firstRouteId = chain.routeIds[0]
    const lineIds = network.linesOnRoutes[firstRouteId]
    const priceTable = buildChainCosts(chain, lineIds, network)
    const terminusPenalty = chain.terminusPenalty
    const currentOrder = network.orders[firstRouteId].map((lineId) => lineIds.indexOf(lineId))
    const bestOrder = findBestOrder(lineIds.length, priceTable, terminusPenalty)
    const improved = orderCost(bestOrder, priceTable, terminusPenalty) < orderCost(currentOrder, priceTable, terminusPenalty) - STABILIZER
    if (improved) {
        storeChainOrder(chain, bestOrder.map((index) => lineIds[index]), network)
    }
    return improved // return whether we achieved improvement
}

function buildChainCosts(chain, lineIds, network) {
    const n = lineIds.length
    const priceTable = lineIds.map(() => new Array(n).fill(0))
    for (const routeId of chain.routeIds) {
        const route = network.routes[routeId]
        for (const stationId of [route.stationA, route.stationB]) {
            if (network.joiningStations.has(stationId)) {
                continue
            }

            const exits = lineIds.map((lineId) => network.connections[`${stationId}:${routeId}:${lineId}`] ?? [])
            const mirrored = isMirrored(chain, route, stationId)
            for (let i = 0; i < n; i++) {
                for (let j = 0; j < n; j++) {
                    if (i === j) {
                        continue
                    }
                    const cost = computeCrossingCost(route, stationId, lineIds[i], lineIds[j], exits[i], exits[j], network)
                    if (mirrored) {
                        priceTable[j][i] += cost
                    } else {
                        priceTable[i][j] += cost
                    }
                }
            }
        }
    }
    return priceTable
}

function isMirrored(chain, route, stationId) {  // we are arriving at stationId, therefore for its order to not be mirrored for us, we expect original orientation if arriving at stationB and reverse if arriving at stationA along this route
    return (stationId === route.stationA) !== chain.reverseOrientation[route.id]
}

function positionWhenLeaving(route, order, stationId, lineId) { // position of the line when looking along the route away from the stationId node (if we look from stationB the order is mirrored)
    const index = order.indexOf(lineId)
    return route.stationA === stationId ? index : order.length - 1 - index
}

function calculateClockwiseTurn(arrivalRoute, exitRoute, stationId, headings) { // when arriving at node, under what clockwise angle do we turn (smaller the turn, more to the left it is, versus bigger the turn, more to the right it is)
    const headingDifference = headings[arrivalRoute.id][stationId] - headings[exitRoute.id][stationId]
    return (headingDifference + 2 * Math.PI) % (2 * Math.PI)  // because of how modulo for negative numbers works in JS, we add full circle rotation in case the angle was negative and modulo it (in case it was positive) so that we have positive amount of rotation
}

function computeCrossingCost(route, stationId, lineX, lineY, exitsX, exitsY, network) {
    let cost = 0
    for (const exitX of exitsX) {
        for (const exitY of exitsY) {
            if (exitX !== exitY) {  // the line pair splits up - the line turning more to the right should be the right one in the pair
                const gapX = calculateClockwiseTurn(route, network.routes[exitX], stationId, network.headings)
                const gapY = calculateClockwiseTurn(route, network.routes[exitY], stationId, network.headings)
                if (gapX > gapY) {  // the left line turned more than the right one, so we have +1 crossing
                    cost++
                }
            } else {    // the line pair stays together - crossing still occurs if route we connect to has this pair ordered the other way around
                // THIS else BRANCH IS NOT USED FOR NON-IMPLICIT ORDERS WHEN THIS FUNCTION IS CALLED FROM computePricesAndLinks SINCE ORDERS IN NETWORK ARE FILLED OUT LATER - COSTS FOR THIS SWITCH-AROUND CASE ARE COMPUTED SEPARATELY IN computePricesAndLinks THEN
                const nextOrder = network.orders[exitX]
                if (!nextOrder) {   // the order of the other route we connect to was not determined yet, therefore we can't conflict with it
                    continue
                }
                const nextRoute = network.routes[exitX]
                const positionX = positionWhenLeaving(nextRoute, nextOrder, stationId, lineX)
                const positionY = positionWhenLeaving(nextRoute, nextOrder, stationId, lineY)
                if (positionY < positionX) {    // the right route goes to the left when leaving the node
                    cost++
                }
            }
        }
    }
    return cost
}

function computePricesAndLinks(question, chainsOfRoutes, network) {
    const { chain, linePairIdentificator, lineX, lineY } = question // we need just these properties here
    for (const routeId of chain.routeIds) {
        const route = network.routes[routeId]
        for (const stationId of [route.stationA, route.stationB]) {
            if (network.joiningStations.has(stationId)) {   // just a node in the middle of the chain that is not relevant here
                continue
            }
            const exitsX = network.connections[`${stationId}:${routeId}:${lineX}`] ?? []
            const exitsY = network.connections[`${stationId}:${routeId}:${lineY}`] ?? []
            const mirrored = isMirrored(chain, route, stationId)

            // we add costs based on if we detect the lines cross one another
            const priceIfXLeft = computeCrossingCost(route, stationId, lineX, lineY, exitsX, exitsY, network)
            const priceIfYLeft = computeCrossingCost(route, stationId, lineY, lineX, exitsY, exitsX, network)
            question.price[1] += mirrored ? priceIfYLeft : priceIfXLeft
            question.price[0] += mirrored ? priceIfXLeft : priceIfYLeft

            // The lines stay together on the next route: link to that chain's answer for the same pair.
            // Each passage is handled from the route with the smaller id only.
            for (const exitId of exitsX) {  // there can be more exit routes if line branched so account for every one
                // if the other line does not exit by this route, there's no extra cost to inherit fot them crossing somewhere ahead
                // also the link will be visited from both sides, so routeId and exitId route pair will be encountered in opposite direction again at this node, but they should add cost only once, so do it only for one of these (ensured by routeId > exitId)
                if (!exitsY.includes(exitId) || routeId > exitId) {
                    continue
                }
                const otherChain = chainsOfRoutes.get(exitId)
                const questionOfOtherChain = otherChain?.questions.get(linePairIdentificator)
                if (!questionOfOtherChain || questionOfOtherChain === question) { // if the other chain agrees on answer to question to which line should be left, there's no extra cosst
                    continue
                }

                // CROSSINGS WHEN LINES CONTINUE ON THE SAME EXIT ROUTE ARE PRICED HERE, NOT IN computeCrossingCost, IN THIS PHASE
                const sameMeansCrossing = mirrored === isMirrored(otherChain, network.routes[exitId], stationId)
                if (!question.questionLinks.has(questionOfOtherChain)) {
                    const link = {
                        priceIfSame: 0,
                        priceIfDifferent: 0
                    }
                    question.questionLinks.set(questionOfOtherChain, link)
                    questionOfOtherChain.questionLinks.set(question, link)
                }
                if (sameMeansCrossing) {
                    question.questionLinks.get(questionOfOtherChain).priceIfSame++
                } else {
                    question.questionLinks.get(questionOfOtherChain).priceIfDifferent++
                }
            }
        }
    }
}

function getLinkPrice(link, answerA, answerB) {
    return answerA === answerB ? link.priceIfSame : link.priceIfDifferent
}

function solveQuestions(questions) {
    // we will build trees of linked questions of the pair via BFS (because of line branching)
    const order = []
    const visitedQuestions = new Set()
    for (const start of questions) {    // multiple trees are plausible because the line pair can separate and join again later - its utilized chains don't have to form continuous graph
        if (visitedQuestions.has(start)) {
            continue
        }
        visitedQuestions.add(start)
        start.parent = null // tree root
        const queue = [start]
        for (let i = 0; i < queue.length; i++) {
            const question = queue[i]
            order.push(question)
            for (const neighbour of question.questionLinks.keys()) {
                if (visitedQuestions.has(neighbour)) {
                    continue
                }
                visitedQuestions.add(neighbour)
                neighbour.parent = question
                queue.push(neighbour)
            }
        }
    }

    // first traversal is bottom-up to calculate cheapest cost of each subtree for each answer and bubble up the price list to root
    for (const question of questions) {
        question.down = [question.price[0], question.price[1]]  // question.down will store the cheapest price of this question and everything below it for both possible answers to this question
    }
    for (let i = order.length - 1; i >= 0; i--) {
        const question = order[i]
        if (!question.parent) { // root reached
            continue
        }
        const link = question.questionLinks.get(question.parent)
        // still a classic dynamic programming. but we push answer one level above instead of pulling it from one level bellow, because we base our answer on what it would cost us to link with parent then
        question.up = [0, 1].map((parentAnswer) =>   // question.up will store the cheapest price of this subtree for each possible parent's answer
            Math.min(
                question.down[0] + getLinkPrice(link, 0, parentAnswer), // the middle argument to getLinkPrice is answer we would choose here
                question.down[1] + getLinkPrice(link, 1, parentAnswer))
        )
        question.parent.down[0] += question.up[0]   // push the whole subtree's answer cost to parent's subtree
        question.parent.down[1] += question.up[1]   // push the whole subtree's answer cost to parent's subtree
    }

    // we have to now do top-down traversal because we pushed the priced options to root, but questions bellow don't know the prices of their answers in context of the full tree yet, since those are affected by decisions above them
    for (const question of order) {
        if (!question.parent) { // root
            question.best = [question.down[0], question.down[1]]    // question.best will store the cheapest price of the whole tree based on this question's answer
            continue
        }
        const parent = question.parent
        const link = question.questionLinks.get(parent)
        question.best = [0, 1].map((answer) =>
                question.down[answer] + Math.min(
                    parent.best[0] - question.up[0] + getLinkPrice(link, answer, 0),    // we subtract the price of subtree (question.up as that's what parent sees) to get price of tree above, and we instead add the price based on what we answer in this question plus cost to link it to tree above
                    parent.best[1] - question.up[1] + getLinkPrice(link, answer, 1)
                )
        )
    }

    // One consistent set of answers, used to break ties between equally cheap orders.
    // we now know the costs, but we need to make final decisions based on them - a dynamic programming "choice-path" reconstruction
    for (const question of order) {
        if (!question.parent) { // root
            question.decided = question.best[1] <= question.best[0] + STABILIZER ? 1 : 0    // question.decided stores the final answer whether we swap this pair of routes in this chain or not
            continue
        }
        const link = question.questionLinks.get(question.parent)
        const price0 = question.down[0] + getLinkPrice(link, 0, question.parent.decided)
        const price1 = question.down[1] + getLinkPrice(link, 1, question.parent.decided)
        question.decided = price1 <= price0 + STABILIZER ? 1 : 0
    }
}

function findBestOrder(n, priceTable, terminusPenalty) {    // find best complete ordering for the chain by dynamic programming - heavily optimized because this is very computationally expensive
    const maskCount = 1 << n    // 2^n binary masks, each will represent a selection of lines within the bundle
    const leftCost = new Float64Array(maskCount * n)    // here cost for adding another line to the right of current mask's lines will be stored
    const size = new Uint8Array(maskCount)  // number of lines in the mask-determined set (faster to store than to calculate every time), array is full of 0s at initiation
    for (let mask = 1; mask < maskCount; mask++) {  // iterate though every possible mask = every possible set of lines
        const lowestBit = mask & -mask  // -mask = complement of mask + 1, after bitwise and-ing we get the lowest bit because that's where the +1 bubbled up and where the mask and complement of it won't have opposite value
        const i = 31 - Math.clz32(lowestBit)    // clz = count leading zeroes, by subtracting from 31st position we get the position of bit from the right
        const rest = mask ^ lowestBit   // the mask without the line
        size[mask] = size[rest] + 1
        for (let j = 0; j < n; j++) {   // iterate through possible positions of the line in bundle
            leftCost[mask * n + j] = leftCost[rest * n + j] + priceTable[i][j]  // store the cost for positioning of this line on position j based on how much did all the lines left of it cost and how much will positioning this line i on position j, therefore left of line j cost
        }
    }

    const bestCost = new Float64Array(maskCount).fill(Infinity) // cheapest cost per mask
    const lastPlaced = new Int8Array(maskCount) // which line was placed last (rightmost) to get the best cost for the mask
    bestCost[0] = 0
    for (let mask = 0; mask < maskCount; mask++) {
        const placed = size[mask]   // how many lines are already to the left
        for (let j = 0; j < n; j++) {
            if (mask & (1 << j)) {  // mask and-ed with 2^j tells us if line j is already in the mask
                continue
            }
            const distanceFromEdge = Math.min(placed, n - 1 - placed)
            const cost = bestCost[mask] + leftCost[mask * n + j] + terminusPenalty[j] * distanceFromEdge    // price in the penalty if j-th line terminates distanceFromEdge deep inside the bundle
            const newMask = mask | (1 << j) // j-th line added to the mask (again the same principle, binary or with 2^j)
            if (cost < bestCost[newMask]) { // we improved the cost of mask by placing the j-th line here
                bestCost[newMask] = cost
                lastPlaced[newMask] = j
            }
        }
    }

    const order = []    // actual ordering to be reconstructed
    let mask = maskCount - 1    // we walk back from the last placed line
    while (mask > 0) {
        const j = lastPlaced[mask]
        order.push(j)
        mask ^= 1 << j  // bitwise xor removes the line from the mask and we continue to another line that was placed just before this one
    }
    return order.reverse()  // we appended the lines to array from last to first, so reverse
}

function buildStartingOrders(bundles, network) {    // determine initial ordering for every chain (not guaranteed to produce the optimal result yet)
    const questionsOfPairs = new Map()
    const chainsOfRoutes = new Map()
    for (const chain of bundles) {
        const lineIds = network.linesOnRoutes[chain.routeIds[0]]
        chain.questions = new Map()
        for (const routeId of chain.routeIds) {
            chainsOfRoutes.set(routeId, chain)
        }
        for (let i = 0; i < lineIds.length; i++) {
            for (let j = i + 1; j < lineIds.length; j++) {  // go through every line pair of the chain
                const linePairIdentificator = `${lineIds[i]},${lineIds[j]}`
                const question = {  // a question whether in chain line X is left of line Y (in pair X - Y in that chain)
                    chain: chain,
                    linePairIdentificator: linePairIdentificator,
                    i: i,
                    j: j,
                    lineX: lineIds[i],
                    lineY: lineIds[j],
                    price: [0, 0],  // price[0] is cost for answering no, price[1] is cost for answering yes, on the line's question
                    questionLinks: new Map()    // connections to the same line pairs on neighbouring chains
                }
                chain.questions.set(linePairIdentificator, question)
                if (!questionsOfPairs.has(linePairIdentificator)) {
                    questionsOfPairs.set(linePairIdentificator, [])
                }
                questionsOfPairs.get(linePairIdentificator).push(question)
            }
        }
    }

    for (const questions of questionsOfPairs.values()) {
        for (const question of questions) {
            computePricesAndLinks(question, chainsOfRoutes, network)
        }
    }
    for (const questions of questionsOfPairs.values()) {
        solveQuestions(questions)
    }

    for (const chain of bundles) {
        const lineIds = network.linesOnRoutes[chain.routeIds[0]]
        const priceTable = lineIds.map(() => new Array(lineIds.length).fill(0)) // table where cost of each line pair ordering within the chain is found
        for (const question of chain.questions.values()) {
            priceTable[question.i][question.j] = question.best[1] + (question.decided === 0 ? OVERRULE_PENALTY : 0)   // price if i is left of j in this chain + penalty if the answer disagrees with decided value to enforce decided order instead of any equal order
            priceTable[question.j][question.i] = question.best[0] + (question.decided === 1 ? OVERRULE_PENALTY : 0)   // price if j is left of i in this chain + the same kind of penalty
        }
        const order = findBestOrder(lineIds.length, priceTable, chain.terminusPenalty).map((index) => lineIds[index])
        storeChainOrder(chain, order, network)
    }
}