## Intent

Add a multiply(a, b) function to calc.js with a test. Keep the existing public API intact; additive change only.

## What Changed
- Added a new `multiply(a, b)` function to `calc.js` that returns `a * b`, and exported it alongside the existing `add` and `subtract` (existing exports unchanged).
- Added a `multiply` test in `calc.test.js` asserting `multiply(3, 4)` equals `12`.

## Risk Assessment

✅ Low: Purely additive multiply(a, b) with an export and a test that uses an independent worked example (3*4=12). The existing add and subtract API is unchanged.

## Testing

The baseline `node --test` run passes all three tests. I also loaded calc.js the way a consumer would and called each export. The exports are add, subtract and multiply, and add and subtract still return the right values. multiply returned correct results for positive, negative, zero and fractional inputs. No findings.

- Live validation: ✅ go - 3 of 3 scenarios driven live against the product

| Scenario | Result | Live | Evidence |
| --- | --- | --- | --- |
| Existing API intact: require calc.js, add(1,2)=3 and subtract(5,3)=2, and the exports are exactly add, subtract and multiply | ✅ pass | live | run.txt |
| multiply works for typical, negative, zero and fractional inputs: 3x4=12, -2x5=-10, 7x0=0, 0.5x4=2 | ✅ pass | live | run.txt |
| The shipped test for multiply passes under node --test | ✅ pass | live | node --test output: 3 pass, 0 fail |


<details>
<summary>Evidence: consumer run output</summary>

```text
add,subtract,multiply
3 2 12 -10 0 2
```
</details>

## Pipeline

Updates from [git push no-mistakes](https://github.com/kunchenguid/no-mistakes)

<!-- no-mistakes-pipeline-attestation:v1 {"head_sha":"0f26435cad86f00263cf7c191c8914fee3155051","steps":[{"step":"intent","status":"completed"},{"step":"rebase","status":"completed"},{"step":"review","status":"completed"},{"step":"test","status":"completed"},{"step":"document","status":"completed"},{"step":"lint","status":"completed"},{"step":"push","status":"completed"},{"step":"pr","status":"running"},{"step":"ci","status":"pending"}],"live_validation":{"verdict":"go","live":3,"total":3}} -->

<details>
<summary>✅ **Intent** - passed</summary>

✅ No issues found.
</details>

<details>
<summary>✅ **Rebase** - passed</summary>

✅ No issues found.
</details>

<details>
<summary>✅ **Review** - passed</summary>

✅ No issues found.
</details>

<details>
<summary>✅ **Test** - passed</summary>

✅ No issues found.
- Live validation: ✅ go - 3 of 3 scenarios driven live against the product

| Scenario | Result | Live | Evidence |
| --- | --- | --- | --- |
| Existing API intact: require calc.js, add(1,2)=3 and subtract(5,3)=2, and the exports are exactly add, subtract and multiply | ✅ pass | live | run.txt |
| multiply works for typical, negative, zero and fractional inputs: 3x4=12, -2x5=-10, 7x0=0, 0.5x4=2 | ✅ pass | live | run.txt |
| The shipped test for multiply passes under node --test | ✅ pass | live | node --test output: 3 pass, 0 fail |

- `node --test`
- <code>`node --test` (3 tests pass)</code>
- <code>`node -e` script requiring ./calc and calling every export</code>
</details>

<details>
<summary>✅ **Document** - passed</summary>

✅ No issues found.
</details>

<details>
<summary>✅ **Lint** - passed</summary>

✅ No issues found.
</details>

<details>
<summary>✅ **Push** - passed</summary>

✅ No issues found.
</details>

