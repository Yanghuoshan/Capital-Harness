"""Small stack language for causal price features. No eval or dynamic imports."""
OPS = ("add", "sub", "min", "max")
FEATURES = ("roc", "mean", "range", "channel")
METHODS = ("explore", "tune", "compose")


def validate(code):
    if not isinstance(code, list) or not 1 <= len(code) <= 9:
        raise ValueError("program length")
    depth = 0
    for op in code:
        if isinstance(op, list) and len(op) == 2 and op[0] in FEATURES:
            if type(op[1]) is not int or not 2 <= op[1] <= 60:
                raise ValueError("lookback")
            depth += 1
        elif op in OPS and depth >= 2:
            depth -= 1
        else:
            raise ValueError("invalid instruction")
    if depth != 1:
        raise ValueError("stack")


def execute(code, history):
    stack = []
    price = history[-1]
    for op in code:
        if isinstance(op, list):
            feature, n = op
            segment = history[-n-1:-1]
            if feature == "roc":
                v = (price-segment[0])*10000//segment[0]
            elif feature == "mean":
                v = price*n*10000//sum(segment)-10000
            elif feature == "range":
                v = (max(segment)-min(segment))*10000//price
            else:
                v = (2*price-max(segment)-min(segment))*5000//price
            stack.append(v)
        else:
            b, a = stack.pop(), stack.pop()
            stack.append({"add": a+b, "sub": a-b, "min": min(a,b), "max": max(a,b)}[op])
    return stack[0]


def signal(prices, code):
    if len(prices) < 61:
        return False
    trend = 3*sum(prices[-20:]) > sum(prices[-60:])
    return trend and (not code or execute(code, prices) > 0)


def measure(prices, code, count):
    # Next-close execution, 26 bps per side: double fees and estimated spread.
    nav = peak = 100_000_000
    drawdown = trades = 0
    held = pending = False
    for i in range(len(prices)-count, len(prices)):
        if held:
            nav = nav*prices[i]//prices[i-1]
        if held != pending:
            nav = nav*9974//10000
            trades += 1
            held = pending
        pending = signal(prices[i-60:i+1], code)
        peak = max(peak, nav)
        drawdown = max(drawdown, (peak-nav)*100_000_000//peak)
    if held:
        nav = nav*9974//10000
        trades += 1
        drawdown = max(drawdown,(peak-nav)*100_000_000//peak)
    return dict(net=nav-100_000_000, dd=drawdown, trades=trades)


def learn(prices, prior, seed):
    """Only the previous frozen challenger may graduate. New trials see past bars."""
    incumbent = prior.get("active", [])
    pending = prior.get("candidate", [])
    for program in (incumbent, pending):
        if program:
            validate(program)
    methods = prior.get("methods", {k: [0, 0, 8] for k in METHODS})
    shadow = None
    live = measure(prices, incumbent, 180)
    base = measure(prices, [], 180)
    if live["net"] < base["net"] or live["dd"] > base["dd"]:
        incumbent, live = [], base
    if pending:
        score = measure(prices, pending, 180)
        passed = (score["net"] > max(0, live["net"]) and score["dd"] <= live["dd"]
                  and score["trades"] >= 2)
        shadow = dict(result=score, benchmark=live, passed=passed)
        stats = methods[prior["method"]]
        stats[0] += 1
        stats[1] += int(passed)
        # Evolve mutation radius. Widen after failed validation, refine after a win.
        stats[2] = max(2, min(28, stats[2] + (-2 if passed else 3)))
        if passed:
            incumbent = pending

    def priority(k):
        n, wins, _ = methods[k]
        return (wins+1)/(n+2) + 1/(n+1)
    method = max(METHODS, key=priority)
    radius = methods[method][2]

    def rand(n):
        nonlocal seed
        seed = (seed*1664525 + 1013904223) % (2**32)
        return seed*n//(2**32)

    def atom():
        return [FEATURES[rand(4)], 2+rand(59)]

    parent = incumbent or pending or [atom()]
    trials = []
    for _ in range(8):
        if method == "tune":
            code = [[op[0], max(2, min(60, op[1]+rand(2*radius+1)-radius))]
                    if isinstance(op, list) else op for op in parent]
        elif method == "compose":
            code = (parent if len(parent) < 9 else [atom()]) + [atom(), OPS[rand(4)]]
        else:
            code = [atom(), atom(), OPS[rand(4)]]
        validate(code)
        result = measure(prices, code, len(prices)-60)
        trials.append(dict(code=code, result=result, score=result["net"]-result["dd"]))
    winner = max(trials, key=lambda t: t["score"])
    return dict(active=incumbent, candidate=winner["code"], method=method,
                methods=methods, shadow=shadow, trials=trials, parent=parent)


def run(data):
    result = {}
    for i, (symbol, prices) in enumerate(data["prices"].items()):
        if not prices or len(prices) > 540 or not all(type(p) is int and p > 0 for p in prices):
            raise ValueError("bad prices")
        prior = data["prior"].get(symbol, {})
        next_lab = learn(prices, prior, data["seed"]+101*i) if data["learn"] else None
        code = (next_lab or prior).get("active", [])
        if code:
            validate(code)
        result[symbol] = dict(signal=signal(prices, code), lab=next_lab)
    return result
