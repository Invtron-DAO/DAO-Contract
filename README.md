# **INVTRON DAO: Smart Contract Guide (RV09)**

This guide covers the INVTRON DAO contracts as they are in this repository: what each contract does, every function a user, Endorser, E-CEO or integrator can call, and the settings fixed at deployment. The deploy scripts write the addresses and the compiled ABIs into `info/` (`addressInfo.json`, `ABI.json`, `GM-ABI.json`, `FM-ABI.json`, `WL-ABI.json`, `INVUSD-ABI.json`, `BM-ABI.json`). Those files are from the last deployment; the ABIs of the code as it is now are in `artifacts/` after `npx hardhat compile`.

The contracts are not audited and none of them is upgradeable.

## Contracts

| Contract | Role |
| --- | --- |
| `INVTRON_DAO` | The INV token (ERC-20, 18 decimals), transfer locks, holding-age tracking, Endorser support, proxy voting by signature, INV-USD conversion, the yearly mint cap, the price feed and its swap, fees and the non-voting list. It is composed of `ExchangeManager` (conversion, price feed, mint cap). |
| `GovernanceManager` | E-CEO applications, elections, activation and removal, the Endorser board, the Endorser bar, and every Endorser-majority vote. It is composed of `CeoManager` (E-CEO state). Deployed separately. |
| `FundingManagerContract` | Funding requests, holder votes, anti-sniping, release, rejection, INV-USD minting and PoDD rewards. Deployed separately. |
| `BuybackManager` | Payments from funded startups in a stablecoin (the DAO's share of their yearly profit, and of the price when they are sold), their approval by the Endorsers and the E-CEO, and the small INV purchases in one Uniswap v2 pool, each burned at once. It is the DAO's fixed `buybackWallet`. Nobody can take money or INV out of it. |
| `WhitelistManager` | On-chain record of off-chain identity verification (roles, expiry, verifier, salted fingerprint), verifier and access-logger appointments, public profile hashes and access-log roots. No personal data. |
| `InvUsdToken` | The INV-USD funding token, owned by the DAO. It can only be minted and burned: every transfer between two addresses reverts. |

Libraries: `EndorserLib`, `DelegateLib`, `FundingLib`, `VotingLib`, `PriceLib`, `ProposalLib`, `EventLib`, `Errors`. The contracts in `contracts/test/` (a price feed, a stablecoin and a Uniswap v2 pool) are for tests and are never deployed to mainnet.

## Deployment order and wiring

1. `WhitelistManager()`
2. `InvUsdToken()`
3. `FundingManagerContract(FundingConfig)`
4. `GovernanceManager(initialCeo, initialEndorsers, GovernanceConfig)`
5. `BuybackManager(stablecoin, uniswapV2Factory)`
6. `INVTRON_DAO(priceFeed, treasuryOwner, invUsd, whitelist, fundingManager, governance, buybackManager, DaoConfig, nonVotingWallets)`
7. `governance.setDao(dao)`. This fixes each initial Endorser's INV bar at the price the DAO read at its deployment.
8. `buybackManager.setDao(dao)`. Its jump guard starts at that same price.
9. `whitelist.setDao(dao)` and `fundingManager.setDao(dao)`
10. `invUsd.transferOwnership(dao)`

The stablecoin/INV pool can only be created afterwards, because the DAO is the INV token. Create it with the factory from step 5. Until it exists, purchases wait and payments are still accepted.

Each `setDao` is for the deployer only, once. The deploy scripts check every receipt and the final wiring, and abort on any mismatch.

## Settings fixed at deployment

All settings are fixed for the life of the contracts. The mainnet script `scripts/dv-main.js` refuses to broadcast if a value is missing or outside the allowed range (`scripts/lib/deploy-checks.js`). The testnet column is the value in `constructor.env`.

`FundingConfig` (constructor argument of `FundingManagerContract`, in this order):

| Field | Getter | Meaning | Mainnet rule | Testnet |
| --- | --- | --- | --- | --- |
| `minForVoters` | `minForVoters()` | Least counted in-favour voters for a request to pass | exactly 200 | 1 |
| `endorserVotesForFundingPass` | `ENDORSER_VOTES_FOR_FUNDING_PASS()` | Floor of the Endorser votes that open a request (a majority is also needed) | exactly 14 | 3 |
| `baseRateBps` | `BASE_RATE_BPS()` | Voting Value rate of a new balance (5 = 0.05%) | at least 1, at most `maxRateBps` | 5 |
| `maxRateBps` | `MAX_RATE_BPS()` | Rate of a matured balance (50 = 0.5%) | at most 1000 (10%) | 50 |
| `maturationPeriod` | `MATURATION_PERIOD()` | Seconds to reach the maximum rate (`_maturationDays` in days) | 30 to 1095 days | 360 days |
| `poddSharePct` | `PODD_SHARE_PCT()` | PoDD reward as a percentage of the vote value | 1 to 50 | 22 |
| `minCountedHoldingUsd` | `MIN_COUNTED_HOLDING_USD()` | INV holding, valued in USD (6 decimals), an address needs to count as a funding voter | at least $500 | 1 (0.000001 USD) |
| `minSoftCap` | `MIN_SOFT_CAP()` | Smallest soft cap a request may set (USD, 6 decimals) | at least $1,000 | 1 |
| `minDaoShareBps` | `MIN_DAO_SHARE_BPS()` | Smallest share of a startup, in basis points, that the soft cap has to give the DAO | exactly 500 (5%) | 500 |
| `maxDaoShareBps` | `MAX_DAO_SHARE_BPS()` | Largest share, in basis points, that the hard cap may give the DAO | exactly 1000 (10%) | 1000 |

`GovernanceConfig` (last constructor argument of `GovernanceManager`, in this order):

| Field | Getter | Meaning | Mainnet rule | Testnet |
| --- | --- | --- | --- | --- |
| `endorserVotesForCeoPass` | `ENDORSER_VOTES_FOR_CEO_PASS()` | Floor of the Endorser votes that open an E-CEO application (a majority is also needed) | exactly 14 | 3 |
| `minSeatSupportUsd` | `MIN_SEAT_SUPPORT_USD()` | Support, valued in USD (18 decimals), a candidate needs to take any Endorser seat | exactly $10,000 | 1 wei of USD |
| `minCeoVoters` | `MIN_CEO_VOTERS()` | Counted voters (for or against) an E-CEO election needs | exactly 200 | 1 |
| `ceoRemovalVotes` | `ceoRemovalVotes()` | Least Endorser votes for decisions that grant or remove power (1 to 50); a majority is also needed | exactly 10 | 3 |
| `minCeoVoteValueUsd` | `MIN_CEO_VOTE_VALUE_USD()` | Ballot value in USD (18 decimals) a holder needs to count toward `minCeoVoters` | at least $100 | 1 wei of USD |

`DaoConfig` (argument of `INVTRON_DAO`, in this order):

| Field | Getter | Meaning | Mainnet rule | Testnet |
| --- | --- | --- | --- | --- |
| `minValidPrice` | `MIN_VALID_PRICE()` | Lowest TWAP (18 decimals) for application and request fees, eligibility and conversions | $0.000001 to $1 | 1e12 ($0.000001) |
| `maxPriceAge` | `maxPriceAge()` | Oldest accepted age of the latest feed round, in seconds | 3600 to 86400 | 86400 |
| `yearlyMintCapBps` | `yearlyMintCapBps()` | Cap on new INV per 365-day year, in bps of the 1B initial supply | exactly 500 (5%) | 500 |
| `conversionFeeBps` | `conversionFeeBps()` | Share of converted INV minted to the treasury | 0 to 1000 | 100 (1%) |

The constructors also reject unsafe values on their own, such as zero settings or a contract argument without code.

Addresses (`constructor.env`):

| Key | Contract | Meaning | Mainnet rule | Testnet |
| --- | --- | --- | --- | --- |
| `_priceFeedAddress` | `INVTRON_DAO` | INV/USD Chainlink feed | the proxy address Chainlink lists, not the mock feed; its price is at least `_minValidPrice` and not older than `_maxPriceAge` | set |
| `_treasuryOwner` | `INVTRON_DAO` | Receives fees | different from the feed and the initial E-CEO | set |
| `_stablecoin` | `BuybackManager` | Stablecoin startups pay in, and that buys INV; cannot be changed | exactly USDC (`0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`), 6 decimals | Circle's test USDC |
| `_uniswapV2Factory` | `BuybackManager` | Uniswap v2 factory in which the pool is looked up; cannot be changed | exactly `0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f` | Uniswap's Sepolia factory |
| `_nonVotingWallets` | `INVTRON_DAO` (`isNonVoting`) | Wallets that may not vote with their INV or back a candidate, at most 100 | must include the deployer | empty |
| `_initialCeo` | `GovernanceManager` | First E-CEO | non-zero, not the feed or the treasury | set |
| `_initialEndorsers` | `GovernanceManager` | First Endorser board | 26 to 50, no duplicates | 3 wallets |
| `_verifiers` | `WhitelistManager` | Verifiers appointed after deployment | at least one, no duplicates | not set |
| `_accessLoggers` | `WhitelistManager` | Access loggers appointed after deployment | optional | not set |

Constants: fees $100 (`CEO_APPLICATION_FEE`), $200 (`ENDORSER_APPLICATION_FEE`), $200 (`FUNDING_REQUEST_FEE`), half of each burned; required holdings $25,000 (E-CEO) and $10,000 (Endorser); `VOTING_PERIOD` 72 hours; `TOKEN_LOCK_DURATION` 73 hours; `SUPPORT_LOCK_PERIOD` 30 days; `ELECTED_CEO_ACTIVATION_DELAY` 360 hours (15 days); `MAX_ACTIVE_ENDORSERS` 50; `MAX_NEW_ENDORSERS` 3 per `NEW_ENDORSER_WINDOW` 7 days; `REMOVAL_SEAT_PAUSE` 30 days; `SEAT_PRICE_MAX_AGE` 7 days; `RELEASE_WINDOW` 7 days; `ANTI_SNIPE_WINDOW` 1 hour; `MAX_EXTENSION` 24 hours; `LATE_CUT_THRESHOLD_PCT` 10; `REWARD_STAGE` 24 hours with shares `FIRST_STAGE_SHARE_PCT` 100, `SECOND_STAGE_SHARE_PCT` 75 and `LATE_SHARE_PCT` 50; `REVOCATION_DELAY` 72 hours; `MAX_VERIFICATION_PERIOD` 730 days; `MAX_PRICE_DEVIATION_BPS` 1000; `PRICE_REFERENCE_INTERVAL` 1 day; `MIN_TWAP_COVERAGE` 30 minutes; `FEED_NORMAL_DELAY` 72 hours; `FEED_EMERGENCY_DELAY` 7 days; `FEED_ACTIVATION_WINDOW` 7 days; `DEFAULT_DAILY_LIMIT_PERCENT` 10; `MAX_CONVERSION_FEE_BPS` 1000; `MAX_NON_VOTING_WALLETS` 100.

Constants of `BuybackManager`: `ENDORSER_PERIOD` 72 hours; `CEO_PERIOD` 7 days; `PAYMENT_PERIOD` 30 days; `MAX_PAUSE` 7 days; `PAUSE_COOLDOWN` 7 days; `MAX_FILINGS_PER_CALL` 50; `POOL_SHARE_BPS` 25 (0.25%); `MIN_PURCHASE_USD` 100; `GUARD_STEP_BPS` 1000 (10%); `GUARD_MAX_AGE` 2 days; `GUARD_INTERVAL` 1 day; `PURCHASE_GAS` 1,000,000. Three limits can be changed by the E-CEO and the Endorsers together, within a fixed range:

| Limit | Getter | Starts at | Range |
| --- | --- | --- | --- |
| Largest purchase | `maxPurchase()` | $10,000 | $1,000 to $25,000 |
| Time between two purchases | `purchaseInterval()` | 3 hours | 1 to 24 hours |
| Most a purchase may pay above the reference price, pool fee and price movement included | `maxPremiumBps()` | 2% | 1% to 3% |

## How the rules work

### Prices and fees

- Every INV/USD price is a 1-hour TWAP of the Chainlink feed, read back through up to 24 rounds. The latest round must be no older than `maxPriceAge`.
- Application and request fees, and conversions, revert with `PriceBelowMinimum` under `MIN_VALID_PRICE`.
- If the feed cannot be read (a dead feed), the last accepted price (`lastPrice`) is used for E-CEO applications and for counting election ballots, however old it is. It is used for taking an Endorser seat only if it is at most 7 days old (`SeatPriceTooOld`). Everything else that reads a price needs a live feed.
- Application and request fees are paid in INV from unlocked tokens (`FeeNeedsUnlockedTokens` otherwise) and are not refundable. Approve the `INVTRON_DAO` address first, for all three fees.
- Half of every application and request fee is burned and the other half goes to the treasury; an odd last unit goes to the treasury. One event, `FeePaid`, names the payer and both parts. This burn is not a buy-back record. The conversion fee goes to the treasury in full.

### Voting power and locks

- `getVotes(addr)` is the live INV balance. There are no snapshots and no ERC-20 delegation: `getPastVotes(addr, block)` ignores the block.
- A transfer must leave at least the largest of the active locks (`freeHeadroomTokens`). The locks overlap, so the same tokens may serve all of them:
  - **Funding vote lock.** A funding ballot locks the holder's whole balance for 73 hours after the vote, or until the request can no longer be extended (at most 96 hours), whichever is later.
  - **E-CEO vote lock.** An election ballot locks the whole balance it counted for 73 hours, or until the election can no longer be extended, whichever is later. It does not stop a vote in a later election.
  - **Endorser bar.** A seated Endorser cannot move its bar (`endorserBarInv`) until it leaves the seat.
  - **Candidate holding.** An E-CEO candidate cannot move its $25,000 holding (`ceoHoldingInv`) until it is defeated, expired or voided, or takes office.
  - **Support lock.** When a candidate takes a seat, the votes backing it are locked for 30 days. A locked backer cannot move or recast its Endorser vote, and cannot send, burn or pay a fee with the backing INV. INV received during the lock adds to the support and is locked too, so a locked backer cannot pay any fee. A vote is locked by one seating only. The lock runs to its end even if the candidate leaves the seat.
- Expired vote locks are cleared on the next activity; `unlockYourTokens()` clears them at once.

### Proxy and non-voting wallets

- A holder can let one other wallet cast its E-CEO and funding ballots (`delegateVPbySig`). E-CEO candidates, the E-CEO and Endorsers cannot name a proxy. Applying for E-CEO or taking an Endorser seat removes the wallet's proxy. An E-CEO candidate may still cast the ballots of holders that named it as their proxy, also in its own election. The proposer of a funding request may not cast any ballot on that request.
- A wallet on the non-voting list cannot be the holder of an E-CEO or funding ballot, cannot be named as a proxy and cannot back an Endorser candidate, so it earns no reward. It can still hold, transfer, pay fees and burn. INV moved to an unlisted wallet counts there.

### Endorser board and Endorser votes

- A seat needs a registration (`registerEndorserCandidate`), current Endorser verification, at least $10,000 of INV and support worth at least $10,000. The $10,000 holding is converted to INV once, when the seat is taken, and stored as the bar. Initial Endorsers get their bar at deployment and need no support.
- On a full board (50) the challenger also needs strictly more support than the weakest member, whom it replaces.
- At most 3 new Endorsers are seated in any 7 days, on empty seats and in place of members together, first come, first served. The initial Endorsers do not count. `nextSeatAt()` is the earliest time for the next one (a time in the past means now).
- After the Endorsers removed an E-CEO, no new Endorser is seated for 30 days, so that people it had approved cannot keep joining before a successor can end their approvals. The pause goes on when a successor takes office. It does not apply while fewer than the floor (mainnet 14) are eligible, or while the price feed cannot be read. `nextSeatAt()` includes it, so that time can move earlier. An ordinary handover to an elected successor starts no pause.
- A candidate cannot be seated again until 30 days after its last seating.
- An Endorser is **eligible** while it is seated and holds at least its bar (`isEligibleEndorser`). Verification is checked only when a seat is taken.
- Every Endorser vote counts only voters that are eligible when the votes are counted. A vote does not come back when an Endorser leaves its seat and is seated again. Endorsers cannot vote on their own application or request, or on a payment filing of their own startup.

| Decision | Votes needed |
| --- | --- |
| Open an E-CEO application or a funding request | more than half of the eligible Endorsers, and at least the floor (mainnet 14) |
| Approve a payment filing, a change of a purchase limit, or a pause of the purchases | more than half of the eligible Endorsers, and at least the floor for funding requests (mainnet 14), within 72 hours |
| Cancel a feed proposal, or a pending revocation of an E-CEO record | more than half of the eligible Endorsers |
| Remove the E-CEO, void an elected successor, appoint or dismiss a verifier in a vacancy, propose a feed, approve a change of the conversion brake | more than half of the eligible Endorsers, and at least `ceoRemovalVotes` |

A decision is carried out by the vote that reaches the number. If the eligible count falls afterwards, removal and voiding can be carried out with `enactCeoRemoval` and `enactElectedCeoVoid`, and a feed cancellation with `activatePriceFeed`; the other decisions need one more vote.

### E-CEO elections

- **Apply.** The applicant needs an E-CEO verification that lasts at least 528 hours, $25,000 of INV (locked) and the $100 fee on top of that. The 528 hours do not allow for time spent waiting while other elections run, and renewing the record does not update the stored expiry, so a long wait can void the win.
- **Endorsement.** The application has 72 hours to get the Endorser votes. Only one election runs at a time: while one is in its holder vote, no other application can be opened, and the 72-hour clock of the waiting ones stands still.
- **Holder vote.** 72 hours, weighted by INV. A ballot in the last hour that flips the result extends it by 1 hour, up to 24 hours in total.
- **Result.** Elected if more INV voted for than against and at least `MIN_CEO_VOTERS` holders are counted. A holder is counted only if its ballot is worth at least `MIN_CEO_VOTE_VALUE_USD`. After a successful election, applications made before the result can no longer win: the next `expireCeoApplication` or Endorser vote on one closes it as Defeated.
- **Delay.** The elected successor takes office after 15 days (`activateElectedCeo`). The election is void if the verification expiry stored at application has passed, or if the Endorsers void it during the delay. Revoking the record does not void it.
- **Handover freeze.** While a successor is Elected, the outgoing E-CEO cannot release or reject a request, set the treasury or the daily limit, open the conversion brake, propose a feed, confirm, reject or make a payment filing, pause the purchases or propose a purchase limit, or appoint a verifier or access logger (`CeoHandoverFreeze`). Endorsers cannot approve a brake change or a purchase limit. They can still approve payment filings and pause the purchases.
- **Removal.** The Endorsers can remove the E-CEO. The seat then stays empty until a new election is activated. While it is empty the Endorsers can appoint and dismiss verifiers.

### Funding requests

- **Create.** A wallet verified as Founder pays $200 and states the soft cap, hard cap, valuation, `agreementHash` and the daily conversion limit it saw (`dailyLimitPercent`).
- **The DAO's share.** For its money the DAO gets 5% to 10% of the startup: the amount raised divided by the valuation, which is what the startup is worth including the money it raises. The amount raised is known only after the vote, so both ends are checked when the request is made: the soft cap must give at least 5%, the hard cap at most 10% (`DaoShareOutOfRange`). The hard cap can therefore be at most twice the soft cap. Example: with caps of $150,000 and $250,000 the valuation has to be $2.5M to $3.0M, and at $2.5M a raised amount of $180,000 gives the DAO 7.2%. Each request is checked on its own, so a startup that is funded twice can give more than 10%. The contracts only compare these numbers. The share itself is owed under the agreement, and only for a request that is Executed.
- **Endorsement.** The request has 72 hours to get the Endorser votes, then 72 hours of holder voting.
- **Voting Value.** Each ballot leg is the USD value of the holder's whole balance times a rate that rises linearly from `baseRateBps` to `maxRateBps` over `maturationPeriod` of holding. The age is the weighted average `balanceAge`; selling everything resets it, and time beyond the maturation period does not carry over to newly received INV. One leg never counts more than 10% of the soft cap. A holder votes once per request.
- **Counted voters.** An address counts only if the holding behind its own leg is worth at least `MIN_COUNTED_HOLDING_USD`, whatever its holding time.
- **Pass rule.** At the deadline a request passes if for is larger than against, the raised amount (for minus against, at most the hard cap) reaches the soft cap, and `forVoterCount` reaches `minForVoters`.
- **Extensions.** A ballot in the last hour extends the deadline by 1 hour if it flips the result. It also extends it if the request was passing before the ballot, the ballot lowers the raised amount, and the result is more than 10% below the highest amount seen just before any ballot of the current last-hour window (`lateCutReference`). At most 24 hours in total (`FundingDeadlineExtended`).
- **Release.** The E-CEO has 7 days from the final deadline to release a passed request or reject it. These 7 days do not run while the E-CEO seat is empty or a successor is Elected (`releasePause`). After them, anyone can close the request and it becomes `Vetoed`. A request that did not pass is closed as `Defeated`.
- **Mint.** Once released, anyone can mint: the raised amount is minted as INV-USD to the proposer.

### PoDD rewards

- A ballot earns `PODD_SHARE_PCT` of its Voting Value in newly minted INV, at the price of the vote.
- The share depends on when the ballot was cast: 100% in the first 24 hours of the holder vote, 75% in the second 24 hours, 50% after that.
- In-favour ballots are paid on `Executed`, and on `Vetoed` when the release window lapsed. Nobody is paid on a request the E-CEO rejected.
- Against ballots are paid on `Defeated` only if at least `minForVoters` addresses were counted and the in-favour ballots alone reached the soft cap.
- The total paid on a request is at most the PoDD share of the raised amount (Executed, Vetoed) or of the soft cap (Defeated), shared pro rata before the early-vote share.
- For a ballot cast by a proxy, 90% of the holder's part goes to the holder and 10% to the proxy. The proxy's own power earns a reward of its own.

### Conversion and the mint cap

- The proposer of an Executed request converts INV-USD into INV at the TWAP.
- A request takes the global daily limit (`dailyLimitPercent`, default 10% of the funded amount) when it is submitted, and keeps it. The startup names that percentage in its request; if the setting is different, the submission is refused (`DailyLimitChanged`) and no fee is taken. Everybody can read the limit before the vote (`dailyLimitPercentOf(id)`). The E-CEO together with the Endorsers can hold one request at 1%, and restore it. The limit applies to any 24-hour span.
- **Price guard.** The TWAP may differ from the reference price `lastPrice` by 10% plus 10% per day since the reference was set. A conversion moves the reference only if it is at least 24 hours old. The TWAP must also cover at least 30 minutes and be at least `MIN_VALID_PRICE`, and the conversion must mint at least 1 wei of INV.
- `conversionFeeBps` of the INV is minted to the treasury and the rest to the proposer.
- Conversions and PoDD rewards together may mint at most `yearlyMintCapBps` of the initial supply in each 365-day year counted from deployment. Beyond that the mint reverts with `InflationCapReached` and waits for the next year. Releases are not blocked.

### Payments from startups

`BuybackManager` records what funded startups pay back and turns it into burned INV. What a startup owes is agreed off-chain: the DAO's share (see "Funding requests") of its profit every year, and of the price when it is sold. It is a share of the profit, not of the revenue. Holders of INV do not receive profits: the payments buy INV, and that INV is burned.

1. **File.** The startup files the amount in the stablecoin, whether it is the last payment, and a hash of the evidence (`filePayment`). The E-CEO can file for a startup that no longer can. Each of the two can have one open filing per request. There is no fee.
2. **Endorsers.** They have 72 hours to approve it. Otherwise it expires.
3. **E-CEO.** Has 7 days to confirm or reject it, with a reason code. Otherwise it expires. As with releases, the 7 days do not run while no E-CEO can act. A filing that had expired before stays expired.
4. **Pay.** Anyone can pay a confirmed filing, exactly the approved amount and once. After 30 days it is overdue: it no longer blocks a new filing, but it can still be paid.

A filing marked as the last one closes the startup on record when it is paid. A last filing with the amount zero ("the startup returns nothing") closes it when the E-CEO confirms. Closing is only a record: it does not touch INV-USD or conversions, later filings and payments are still possible, and the first closing date stays.

**Yearly profit shares.** After a year with a profit, the startup files the DAO's part of it, with `last` set to false and the accounts as evidence. The payments of one request add up (`requestReport`), and it stays open until a last filing. A year without a profit needs no filing. The owner has set two rules for these filings: an amount below $1,000 waits until later years bring it to $1,000, and all startups file on the same day of the month, so that the votes fall together. Both belong in the agreement. The contract checks neither, because a last payment may be smaller and a sale can be reported on any day.

**A sale.** When a startup is sold, it receives the money first. It reports the sale, files the DAO's part of the price as its last payment, and pays it. A startup can have one open filing per request, so an open yearly filing has to be paid first.

**Several at once.** An Endorser can vote on up to 50 filings in one transaction (`voteOnFilings`), and the E-CEO can confirm up to 50 (`confirmFilings`). Filings that the single functions would refuse are skipped. This saves network fees: all votes for one payment together cost about 5.0M gas with 26 Endorsers and 15.7M with 50. When everybody votes on 50 filings at a time, it is about 2.1M and 6.4M per payment.

### Purchases of INV

- Payments wait in one queue. `buyBack()` spends money of the oldest payment on INV in the pool and burns that INV in the same transaction, credited to the funding request (`burnForBuyback`). Anyone can call it; the caller gets no reward. Every payment also tries one purchase at once; if none can run, the payment still stands.
- **Size.** The smallest of: the money left in that payment, 0.25% of the stablecoin in the pool, and the largest purchase ($10,000). While 0.25% of the pool is less than $100, that is below $40,000 of stablecoin, purchases wait.
- **Pace.** At least 3 hours between two purchases, all payments together.
- **Price.** A purchase may cost at most 2% more than the reference price, pool fee and price movement included. The reference is the lower of the feed's one-hour average and its latest round (`buybackReferencePrice`). The pool's own price is never the reference. The stablecoin counts as one dollar.
- **Jump guard.** The contract keeps a price of its own (`guardPrice`). Purchases wait while the reference is more than 10% above it, plus 10% for each day since its date, at most 30%. A call that is otherwise ready to buy moves the stored price, at most once in 24 hours, to the reference or up to the limit. In the second case it buys nothing and returns `false`. Because 10% above the new stored price is allowed at once, a guard that is two days old lets purchases run up to 43% above the old price with two calls in a row (1.3 times 1.1). To reach twice the price takes at least two days more.
- **Limits.** The E-CEO proposes a new value within the fixed range (`proposeLimit`) and it applies as soon as the Endorsers approve it (`voteOnLimit`). A new proposal for the same limit replaces the open one. A proposal ends after 72 hours, or when the term or seat of that E-CEO ends.
- **Pauses.** The E-CEO alone can pause the purchases for up to 7 days, and not again until 7 days after that pause ended. The Endorsers can pause them for 7 days without the E-CEO (`voteToPause`), with the same waiting time of their own. Payments and approvals go on during a pause.
- **No way out.** No function takes out the stablecoin or the bought INV, or changes the pool, the stablecoin or the token. Stablecoin or INV sent to the contract directly is not counted as a payment and stays there for good.

`purchaseStatus()` says whether a purchase can run now, and otherwise why not: `NothingWaiting`, `Paused`, `TooSoon`, `NoValidPrice`, `PriceJump`, `NoPool`, `PoolTooThin` or `PriceTooHigh`.

With $4.0M of USDC in the pool, for example, one purchase is at most $10,000, costs about 0.55% in fee and price movement, and moves the pool price by about 0.5%. That is at most $80,000 a day, and a payment of $1M takes about 13 days.

What this does not solve:

- **The chain cannot check the amount.** It proves that the startup paid what was approved, not that this was all it owed. The agreement and the evidence remain a human and legal check.
- **Nobody on the chain knows a startup's profit.** A startup that files nothing may have had none, may be waiting for $1,000, or may hide it. Only the agreement can help, with a right to see the accounts.
- **The chain cannot make a startup pay.** When a startup is sold, it receives the money first. If it does not report the sale, the E-CEO can file the payment, but only the agreement can enforce it.
- **Everyone can see a large payment coming.** Traders can buy before the purchases and sell into them. Small purchases limit the damage but do not prevent it.
- **Whoever owns most of the pool can profit from the purchases.** The owner of half of the liquidity can gain about 1% of a purchase, the owner of 90% about 2%. If the reference price is 10% too high, for example because the feed is late, it is about 4% and 9%. At twice the real price it would be about 15% and 44%. The wallet that holds the project's liquidity should be public.
- **In a small pool, an outsider with borrowed money gains almost as much.** Anyone can swell the pool for one transaction, so the largest purchase is then the only limit on the size. At $10,000 this brings at most about 0.3% of a purchase in a $4M pool, 1.0% at $2M, 1.5% at $1M and 1.9% at $100,000 of stablecoin; never more than the price limit (2%), if the reference is right. Keep the largest purchase at or below 0.25% of the pool as it really is, and lower it when the pool shrinks. At $1,000 the gain stays near 0.3% down to a $500,000 pool.
- **The price feed has to be quick.** Purchases stop once the pool is about 1.4% above the reference. If the feed stands still, that is after three purchases. It should update after a move of about 0.5%.
- **The price feed may depend on this very pool.** If INV trades nowhere else, the feed follows the pool with a delay, and the price limit protects less.
- **The pool cannot change.** If trading moves elsewhere, the money waits until this pool holds at least $40,000 of stablecoin again. Anyone can add it.
- **The contract cannot be replaced.** If it has a fault, INV can still be bought by hand and burned with `burn`, but without a buy-back record.
- **The issuer can freeze the stablecoin.** USDC can be paused and single addresses can be blocked. The money then waits, possibly for good. No other contract depends on these purchases.
- **If the stablecoin loses its value,** the price limit stops the purchases.
- **A very large payment takes long.** If later investors cut the DAO's share to a quarter, a sale for $1 billion brings $12.5M to $25M. At $80,000 a day that takes five to ten months, and all later payments wait behind it. The limits allow one purchase an hour, which is three times as fast. Beyond that, only a bigger pool helps.

### Price-feed swap

- There is no instant swap. The E-CEO proposes a feed (`proposePriceFeed`). It can be activated after 72 hours (normal: the old feed works and the new TWAP is within 10%) or after 7 days (emergency: old feed dead or more than 10% apart).
- While the E-CEO seat is empty or the current feed is dead, the Endorsers can propose a feed. This is always an emergency proposal, and the E-CEO cannot replace it.
- A proposal can be activated only within 7 days after its delay ends; then it lapses. A normal proposal that no longer passes the 10% check is dropped.
- More than half of the eligible Endorsers can cancel a proposal. After its own proposal, and after a cancellation, the E-CEO waits 72 hours before proposing again.

### Identity

- Records are made by the E-CEO or a verifier. A removed verifier's records stop counting, with one exception: when the **E-CEO** dismisses a verifier, the E-CEO role on its records stays until the record expires or is revoked. A dismissal by the Endorsers ends the records entirely.
- The E-CEO cannot end another wallet's live E-CEO-role record at once. Its revocation takes effect after 72 hours, unless the Endorsers cancel it. After a cancellation the E-CEO cannot revoke that record again in the same term. A verifier revokes a record it made at once.
- Verifier and access-logger appointments last one E-CEO term.

## Requirements

- Node.js 20 LTS; `npm install`
- Run the tests with `npm test` (`npx hardhat test`)
- Run the purchases and the attacks on them against the real USDC and Uniswap v2 contracts, on a local fork of mainnet: `FORK_RPC_URL=<mainnet RPC endpoint> npx hardhat test test/RV09-FORK.js`. Without `FORK_RPC_URL` these tests are skipped.
- `npx hardhat compile` fails if a contract exceeds 24 KiB. The test network allows unlimited size, so tests alone do not catch it. `INVTRON_DAO` is compiled with optimizer `runs: 75`, the others with `runs: 200`; all with `viaIR: true`. Current deployed sizes: `INVTRON_DAO` 18.644 KiB, `GovernanceManager` 19.858 KiB, `FundingManagerContract` 15.076 KiB, `BuybackManager` 13.776 KiB, `WhitelistManager` 5.729 KiB, `InvUsdToken` 2.150 KiB.
- Review `npm audit` warnings before a release.

## Deployment

```shell
npx hardhat test
npx hardhat run scripts/dv-test.js --network sepolia        # uses the feed in constructor.env
npx hardhat run scripts/dv-main.js --network mainnet        # validates every setting before broadcasting
npx hardhat run scripts/verify-sepolia.js --network sepolia # verifies an existing Sepolia deployment
```

Two environment files are used (never commit secrets):

- `.env`: `INFURA_PROJECT_ID`, `INFURA_PROJECT_SECRET`, `PRIVATE_KEY` (Sepolia), `Etherscan_API_Key`, and for mainnet `MAINNET_RPC_URL` and `MAINNET_PRIVATE_KEY`.
- `constructor.env`: the addresses above and every setting (`_minForVoters`, `_endorserVotesForCeoPass`, `_endorserVotesForFundingPass`, `_baseRateBps`, `_maxRateBps`, `_maturationDays`, `_poddSharePct`, `_minCountedHoldingUsd`, `_minSoftCap`, `_minDaoShareBps`, `_maxDaoShareBps`, `_minValidPrice`, `_maxPriceAge`, `_yearlyMintCapBps`, `_conversionFeeBps`, `_minSeatSupportUsd`, `_minCeoVoters`, `_ceoRemovalVotes`, `_minCeoVoteValueUsd`).

For the fork test only: `FORK_RPC_URL`, and optionally `FORK_BLOCK`, in the environment.

Notes:

- Addresses must be valid and non-zero.
- `InvUsdToken` is deployed by the scripts, and ownership moves to the DAO.
- Put every wallet that will hold undistributed or unvested INV in `_nonVotingWallets`. The mainnet script checks only that the deployer is there, and the list cannot be changed later.
- Only the initial E-CEO can appoint verifiers. When the deployer is the initial E-CEO, the scripts appoint them and record a one-year Endorser verification for each initial Endorser. Otherwise the scripts print the calls the E-CEO must make, and `dv-main.js` exits with a failure status.
- Each initial Endorser must hold at least its bar of INV ($10,000 at the deployment price) to vote. The scripts do not transfer tokens; send them right after deployment.
- The scripts write `info/addressInfo.json`, the six ABI files and `project-details/ContractRef.txt`. `dv-test.js` also copies them into the dashboard's `src/contracts` folder (`DASHBOARD_DIR`; `SKIP_DASHBOARD_COPY=true` skips it).
- `dv-main.js` waits `DEPLOY_CONFIRMATIONS` blocks (default 1), and up to `DEPLOY_TX_TIMEOUT_MS` (default 600000) for the DAO deployment.
- All 1,000,000,000 INV are minted to the deployer at construction. Vesting and the community airdrop are not on-chain in this repository.

## Minting

INV is minted in only three places: the constructor (the initial supply), `exchangeInvUsdForInv` (conversion, with the treasury fee) and the reward claims (`claimReward`, `claimDelegateReward`). Conversions and rewards share the yearly cap. INV is burned in three places: `burn` (by its holder), half of every application and request fee, and `burnForBuyback` (the purchases of `BuybackManager`). INV-USD is minted only by the DAO when a released request is executed, and burned on conversion.

## **I. Write Functions (State-Changing)**

### **A. INVTRON_DAO: tokens, proxy and locks**

#### **transfer / approve / transferFrom**

* Standard ERC-20. A transfer reverts with `TokensLocked` if it would leave less than the largest active lock.

#### **unlockYourTokens**

* Clears your expired vote locks and updates the global locked total. No inputs.

#### **burn(amount)**

* Burns your own unlocked INV. Not a buy-back record.

#### **burnForBuyback(requestId, amount)**

* `BuybackManager` only (`buybackWallet()`, fixed at deployment). Burns the INV it has just bought and records it against an Executed funding request (`BuybackBurned`). Reverts `OnlyBuybackWallet`, `InvalidFundingId`, `FundingRequestNotExecuted`, `ZeroAmount`, `TokensLocked`.

#### **delegateVPbySig(delegatee, nonce, deadline, v, r, s)**

* Lets `delegatee` cast E-CEO and funding ballots with the signer's voting power, using an EIP-712 signature (`DELEGATE_VP_TYPEHASH`, nonce from `nonces`). Cannot be used while the signer has an active vote lock (`TokensLocked`). Reverts `SignatureExpired`, `InvalidNonce`, `CeoCannotDelegateToOthers`, `EndorserCannotDelegateToOthers`, `NonVotingWallet`.
* A delegate's own power counts once per funding request. A holder's E-CEO ballot cast by the delegate does not use up the delegate's own ballot.

#### **revokeVotingDelegate**

* Removes your proxy at any time, even while locked. Affects future ballots only. Emits `VotingDelegateRevoked`.

#### **voteForEndorser(candidate)**

* Puts your whole balance behind one registered candidate; calling again moves it. Support falls when you send or burn INV and rises when you receive it. If the candidate takes a seat, the vote is support-locked for 30 days. Reverts `SelfVoting`, `NonVotingWallet`, `CandidateNotRegistered`, `SupportLocked`, `NoVotingPower`.

### **B. INVTRON_DAO: conversion, price and treasury**

#### **exchangeInvUsdForInv(requestId, invUsdAmount)**

* Proposer of an Executed request only. Approve nothing: the DAO owns `InvUsdToken` and burns from you. Reverts `FundingRequestNotExecuted`, `OnlyProposer`, `ZeroAmount`, `ExchangeDisabled`, `AmountExceedsRemaining`, `ExceedsDailyLimit`, `TwapCoverageTooLow`, `PriceBelowMinimum`, `PriceOutOfBounds`, `InflationCapReached`. Emits `Exchanged(requestId, user, invUsdAmount, invAmount)` (the amount before the fee) and `ConversionFee`.

#### **setDailyLimitPercent(percent)**

* E-CEO only, not during a handover. 1 to 100 (`InvalidPercent`). Applies to requests submitted afterwards; a submission that still names the old value is refused. Emits `DailyLimitPercentSet`.

#### **proposePriceFeed(newFeed)**

* E-CEO only, not during a handover. The new feed must give a valid TWAP. Replaces the E-CEO's own pending proposal. Reverts `OnlyCeo`, `CeoHandoverFreeze`, `InvalidFeedAddress`, `FeedProposalCooldown`, `FeedProposalPending` (an Endorser proposal is pending and has not lapsed). Emits `PriceFeedProposed`.

#### **activatePriceFeed**

* Anyone, from the end of the delay until 7 days later (`FeedDelayNotElapsed`, `NoPendingFeed`). Instead of activating, it clears the proposal without reverting if it has lapsed (`PriceFeedProposalLapsed`), if the cancel votes are a majority (`PriceFeedProposalCancelled`), or if a normal proposal fails the 10% check (`PriceFeedProposalDropped`). A cancel majority is applied at any time, also before the delay ends. Emits `PriceFeedActivated` on success.

#### **setTreasuryOwner(newOwner)**

* E-CEO only, not during a handover. The treasury receives half of each application and request fee, and the conversion fee. Reverts `TreasuryOwnerZero`. Emits `TreasuryOwnerSet`.

#### **Manager hooks**

* FundingManagerContract only (`OnlyFundingManager`): `prepareFundingVote(caller, tokenHolder)`, `lockTokensForFunding(voter, minUnlock)`, `mintGovByManager`, `mintInvUsdByManager`, `seedExchangeRemaining`.
* GovernanceManager only (`OnlyGovernance`): `prepareCeoBallot(caller, tokenHolder, minUnlock)`, `setGovernanceLock`, `clearVotingDelegate`, `lockSupport`, `cancelPendingFeed`, `proposeFeedByEndorsers`, `endFeedTerm`, `setExchangeBrake`.
* `collectInvFee` can be called by either of the two (`OnlyFundingManager`). Integrators do not call any of these.

### **C. GovernanceManager: E-CEO elections**

A wrong application id reverts `InvalidCeoApplicationId`.

#### **applyForCeo**

* A wallet verified for `ROLE_CEO` applies. Needs $25,000 of INV, which is then locked, and the $100 fee from INV above it (approve the DAO first). The record must stay valid at least 528 hours ahead; its expiry is stored in `ceoVerifiedUntil(applicant)`. Removes the applicant's proxy. The sitting E-CEO and a current candidate cannot apply. Reverts `NotVerified`, `CeoRecordEndsTooSoon`, `ElectedCeoPending`, `CeoApplicationExists`, `PriceBelowMinimum`, `InsufficientInvBalance`, `FeeNeedsUnlockedTokens`.

#### **voteOnCeoByEndorser(id)**

* An eligible Endorser votes on a Pending application. When the votes are a majority and reach `ENDORSER_VOTES_FOR_CEO_PASS`, it becomes Active for 72 hours. Reverts `OnlyEndorser`, `EndorserNotEligible`, `SelfVoting`, `CeoProposalNotPending`, `ElectionNotFinalized` (another election is running), `CeoVotingEnded`, `EndorserAlreadyVoted`. An application from before the last election is closed as Defeated instead.

#### **voteOnCeoByUser(id, inFavor, tokenHolder)**

* A holder, or the holder's proxy, votes on an Active application. Counts and locks the holder's whole balance. One ballot per holder per application. Reverts `CeoProposalNotActive`, `CeoVotingEnded`, `SelfVoting`, `CeoUserAlreadyVoted`, `NoVotingPower`, `NonVotingWallet`, `NotAuthorizedDelegate`. Emits `CeoDeadlineExtended` when it extends the vote.

#### **finalizeCeoVote(id)**

* Anyone, after the vote (`CeoProposalNotActiveFinalization`, `CeoVotingActive`). Until it is called, no other application can be opened.

#### **expireCeoApplication(id)**

* Anyone closes a Pending application after its deadline, or one from before the last election at any time. This releases the holding. Reverts `CeoProposalNotPending`, `CeoVotingActive`.

#### **activateElectedCeo**

* Anyone, after the 15-day delay (`NoElectedCeo`, `ActivationNotReached`). If `ceoVerifiedUntil` has passed, emits `ElectedCeoVoided` and the seat stays as it was. Otherwise the new E-CEO takes office, `ceoTerm` rises, the E-CEO's pending feed proposal is cancelled and the proposal cooldown is reset.

#### **voteToRemoveCeo / withdrawCeoRemovalVote / enactCeoRemoval**

* An eligible Endorser votes to remove the current E-CEO, or withdraws its open vote (no seat check). When the counted votes are a majority and at least `ceoRemovalVotes`, the seat is emptied, the E-CEO's pending feed proposal is cancelled and the 30-day pause for new Endorsers starts. `enactCeoRemoval` (anyone) carries out a removal that already has the votes. Reverts `NoCeo`, `OnlyEndorser`, `EndorserAlreadyVoted`, `NoRemovalVote`, `RemovalNotReached`.

#### **voteToVoidElectedCeo / withdrawElectedCeoVoidVote / enactElectedCeoVoid**

* The same, against an elected successor during the 15-day delay. The sitting E-CEO then continues without the handover freeze. Reverts `NoElectedCeo`, `ActivationDelayOver`, `OnlyEndorser`, `EndorserAlreadyVoted`, `NoRemovalVote`, `VoidNotReached`. Emits `ElectedCeoVoidedByEndorsers` and `ElectedCeoVoided`.

### **D. GovernanceManager: Endorser board**

#### **registerEndorserCandidate**

* One-time registration. Needs `ROLE_ENDORSER` verification, $10,000 of INV and the $200 fee. Reverts `NotVerified`, `InsufficientInvBalance`, `PriceBelowMinimum`, `FeeNeedsUnlockedTokens`, `AlreadyRegistered`.

#### **challengeEndorser(candidate)**

* Anyone can call it for a registered candidate. The seat rules are above. Stores `endorserBarInv(candidate)`, removes the candidate's proxy and support-locks its backers. Reverts `EndorserNotEligible`, `SeatPriceTooOld`, `CandidateNotRegistered`, `CandidateAlreadyActive`, `NotEnoughVotes`, `NewEndorserLimit`, `SupportLockActive`.

#### **renounceEndorserShip**

* Gives up the seat and the registration, frees the bar and voids the Endorser's open votes. Returning needs a new registration and fee. Reverts `OnlyEndorser`. Emits `EndorserRenounced`.

### **E. GovernanceManager: other Endorser votes**

#### **cancelPriceFeed**

* An eligible Endorser votes to cancel the pending feed proposal. A majority cancels it (`NoPendingFeed`).

#### **voteToProposeFeed(newFeed)**

* An eligible Endorser votes to propose a feed. Only while the E-CEO seat is empty or the current feed is dead (`FeedRecoveryNotAllowed`), and while no proposal is stored (`FeedProposalPending`; clear a lapsed one with `activatePriceFeed`).

#### **voteOnVacancyVerifier(who, allowed)**

* While the E-CEO seat is empty (`CeoSeatNotEmpty`), an eligible Endorser votes to appoint or dismiss a verifier.

#### **voteToCancelRevocation(wallet)**

* An eligible Endorser votes to cancel the E-CEO's pending revocation of a record (`NoPendingRevocation`).

#### **openExchangeBrake(requestId, braked) / voteOnExchangeBrake(requestId, braked)**

* The E-CEO asks to lower one request's daily limit to 1% (`braked` true) or to restore it. Eligible Endorsers approve. Not during a handover. Only an executed request with INV-USD left can be opened. Reverts `OnlyCeo`, `CeoHandoverFreeze`, `ExchangeDisabled`, `ExchangeBrakeNotOpen`.

#### **setDao(dao)** (also on the funding manager and the whitelist)

* Deployer only, once (`OnlyDeployer`, `DaoAlreadySet`). Emits `DaoSet`.

#### **endorseFunding(account, requestId, floor)** / **endorseBuyback(account, number, floor)**

* FundingManagerContract only, and BuybackManager only (`OnlyBuybackWallet`).

### **F. FundingManagerContract**

A wrong request id reverts `InvalidFundingId`.

#### **createFundingRequest(details)**

* A wallet verified for `ROLE_FOUNDER`. Pays the $200 fee in INV (approve the DAO first). `details` is a tuple, in order: `projectName`, `softCapAmount`, `hardCapAmount`, `valuation` (USD, 6 decimals; what the startup is worth including the money it raises), `country`, `websiteUrl`, `shortDescription`, `companyRegistrationUrl`, `agreementHash` (bytes32 hash of the signed agreement that gives the DAO its share of the startup; required), `dailyLimitPercent` (the DAO's `dailyLimitPercent()` as the startup saw it).
* The DAO's share, a cap divided by the valuation, must be at least `MIN_DAO_SHARE_BPS` at the soft cap and at most `MAX_DAO_SHARE_BPS` at the hard cap (both limits included). Otherwise it reverts `DaoShareOutOfRange` before the fee is taken.
* `dailyLimitPercent` must equal the global daily limit in force now, and the request keeps it (`dailyLimitPercentOf(id)`). Any other value, higher or lower, reverts before the fee is taken.
* Reverts `NotVerified`, `InvalidFundingCaps`, `SoftCapTooLow`, `InvalidValuation`, `DaoShareOutOfRange`, `AgreementHashRequired`, `DailyLimitChanged`, `PriceBelowMinimum`.

#### **voteOnFundingByEndorser(id)**

* Eligible Endorser, on a Pending request. When the votes are a majority and reach `ENDORSER_VOTES_FOR_FUNDING_PASS`, it becomes Active for 72 hours. Reverts `SelfVoting`, `FundingProposalNotPending`, `FundingVotingEnded`, `OnlyEndorser`, `EndorserNotEligible`, `EndorserAlreadyVoted`.

#### **voteOnFundingByUser(id, inFavor, tokenHolder)**

* Holder, or the holder's proxy, on an Active request. Public and counted at once. The ballot counts the holder's whole balance, plus the proxy's own balance once per request, and locks what it counted. A ballot cast for a holder also uses up the proxy's own ballot on that request: the proxy's own balance, if not used yet, goes to the holder's side. To vote its own balance the other way, the proxy votes for itself first. The proposer cannot cast any ballot, not even as a proxy. Reverts `FundingProposalNotActiveUser`, `FundingVotingEnded`, `SelfVoting`, `FundingUserAlreadyVoted`, `NoVotingPower`, `InvalidTokenHolder`, `NotAuthorizedDelegate`, `NonVotingWallet`.

#### **expireFundingRequest(id)**

* Anyone closes a Pending request after its deadline (Defeated).

#### **finalizeFundingRequest(id)**

* Anyone, after the deadline. Defeated if the request did not pass; Vetoed if it passed and was not released in the release window; otherwise `FundingProposalPassed`. Reverts `FundingProposalNotActive`, `FundingVotingActive`.

#### **releaseFundingRequest(id) / rejectFundingRequest(id, reason)**

* E-CEO, not during a handover, for a passed unreleased request, after the deadline and within the release window (`OnlyCeo`, `CeoHandoverFreeze`, `FundingProposalNotActive`, `ReleaseWindowClosed`, `FundingProposalFailed`, `FundingVotingActive`, `FundingRequestAlreadyApproved`). A rejected request becomes Vetoed; `reason` is a bytes32 code published in `FundingRequestRejected`.

#### **mintTokensForFundingRequest(id)**

* Anyone, once released. Mints `raisedAmount` as INV-USD to the proposer (converted from USD with 6 decimals to 18) and sets the request's daily limit: `dailyLimitPercentOf(id)` percent of that amount. Allowed after the window too. Reverts `FundingProposalNotActiveExecution`, `FundingVotingActive`, `FundingProposalFailed`, `FundingRequestNotApproved`.

#### **claimReward(id) / claimDelegateReward(id)**

* After the request is Executed, Defeated or Vetoed. `claimReward` pays the holder (and the proxy's 10% in the same claim). `claimDelegateReward` pays a proxy for its own power, independently of the holder. Reverts `ProposalNotFinalized`, `AddressDidNotVote`, `VoteMismatch`, `RewardAlreadyClaimed`, `InflationCapReached`.

### **G. WhitelistManager**

#### **setVerifier / setAccessLogger(who, allowed)**

* E-CEO only, not during a handover. Appointments last one E-CEO term (`verifierTerm`, `loggerTerm`). Removing a verifier raises its `verifierEpoch`, which ends the records it made, except the E-CEO role on them. Records made directly by the E-CEO do not depend on any verifier. Reverts `OnlyCeo`, `CeoHandoverFreeze`, `InvalidAddress`.

#### **recordVerification(wallet, roles, expiresAt, commitment)**

* E-CEO or a current verifier. `roles` is a bitmask: `ROLE_FOUNDER` 1, `ROLE_ENDORSER` 2, `ROLE_CEO` 4. `expiresAt` must be in the future and at most 730 days ahead (`InvalidExpiry`). `commitment` is a salted fingerprint, never personal data (`ZeroHash`). A live record can be overwritten only by the address that recorded it or by the E-CEO (`OnlyRecorder`). The E-CEO cannot overwrite another wallet's live E-CEO record with one without the role or with an earlier expiry (`CeoRecordProtected`). Also reverts `OnlyVerifier`, `InvalidAddress`, `InvalidRoles`.

#### **revokeVerification(wallet)**

* Same caller rules. Removes the record and the profile hash. When the E-CEO calls it on another wallet's live E-CEO-role record, it only schedules the end in 72 hours (`VerificationRevocationScheduled`; `RevocationAlreadyPending`, `RevocationBlocked`).

#### **setProfile(hash) / clearProfile**

* A wallet verified for Endorser or E-CEO publishes the hash of its platform-served public profile (`NotCandidate`, `ZeroHash`). Anyone can clear their own.

#### **anchorAccessLog(requestId, logRoot)**

* Access logger only, once per existing request (`OnlyAccessLogger`, `ZeroHash`, `InvalidFundingId`, `AccessLogAlreadyAnchored`).

#### **setVerifierInVacancy / cancelRevocation**

* GovernanceManager only.

### **H. BuybackManager**

A number that is not a filing reverts `InvalidFiling`. Filings, limit proposals and pause votes share one counter, so numbers are not consecutive within one kind. Amounts are in stablecoin units (USDC: 6 decimals).

#### **filePayment(requestId, amount, last, evidenceHash)**

* The startup (proposer) of an Executed request, or the E-CEO for it, not during a handover. `amount` may be zero only with `last`. `evidenceHash` must not be zero. Returns the filing's number. Emits `PaymentFiled`. Reverts `InvalidFundingId`, `FundingRequestNotExecuted`, `OnlyStartupOrCeo`, `CeoHandoverFreeze`, `ZeroAmount`, `ZeroHash`, `FilingOpen` (this side already has an open one).

#### **voteOnFiling(number)**

* An eligible Endorser approves a Pending filing. Not the startup's own wallet, whoever filed (`SelfVoting`). Emits `FilingVoted`, and `FilingEndorsed` with the vote that passes it. Reverts `FilingNotPending`, `OnlyEndorser`, `EndorserNotEligible`, `EndorserAlreadyVoted`.

#### **voteOnFilings(numbers)**

* An eligible Endorser approves several filings at once, at most 50 (`TooManyFilings`), each as with `voteOnFiling`. A filing is skipped if it is not Pending, if it is of the caller's own startup, if the caller has already voted on it, or if the number is not a filing. If all are skipped, the call still succeeds. `FilingVoted` tells which filings got the vote. Reverts `OnlyEndorser` or `EndorserNotEligible` for a caller who may not vote at all.
* With 50 Endorsers, a vote on 50 filings uses up to 13.8M gas. One transaction may use at most 16,777,216, so set the gas limit yourself if your wallet adds a large margin.

#### **confirmFiling(number)** / **rejectFiling(number, reason)**

* E-CEO, not during a handover, within 7 days of the Endorsers' approval. `reason` is a bytes32 code. Emits `FilingConfirmed` (with the date to pay by; 0 when there is nothing to pay, and then `RequestClosed`) or `FilingRejected`. Reverts `OnlyCeo`, `CeoHandoverFreeze`, `FilingNotEndorsed`.

#### **confirmFilings(numbers)**

* E-CEO, not during a handover (`OnlyCeo`, `CeoHandoverFreeze`). Confirms several filings at once, at most 50 (`TooManyFilings`), each as with `confirmFiling`. A filing that is not Endorsed, or whose 7 days are over, is skipped. `FilingConfirmed` tells which ones were confirmed.

#### **expireFiling(number)**

* Anyone. Records that a filing expired (`FilingExpired`). Not needed before a new filing. Reverts `FilingNotLapsed`.

#### **payFiling(number, amount)**

* Anyone. Approve the BuybackManager for the stablecoin first. `amount` must be the approved amount (`WrongPaymentAmount`). Works for confirmed and overdue filings (`FilingNotPayable`). Emits `FilingPaid`, for a last filing `RequestClosed`, and `BuybackPurchase` if the purchase tried at once ran. It needs 1,000,000 gas left for that purchase (`NotEnoughGas`), so that it cannot run out of gas unnoticed; a wallet's estimate includes it, and gas that is not used is not paid for.

#### **buyBack**

* Anyone, no reward. One purchase. Emits `BuybackPurchase`, and `GuardPriceMoved` when it moves the jump guard's price. Returns `false` if it only did that. Reverts `PurchaseBlocked(reason)`; `purchaseStatus()` tells beforehand.

#### **pausePurchases(duration)**

* E-CEO, not during a handover. Seconds, at most 7 days (`InvalidPause`). Reverts `PauseCooldown` until 7 days after the last pause by an E-CEO ended, also for a new E-CEO. Emits `PurchasesPaused`. A pause cannot be ended early.

#### **voteToPause**

* An eligible Endorser. The first vote opens a pause vote of 72 hours (`PauseVoteOpened`); the vote that passes it pauses the purchases for 7 days (`PauseVoted`, `PurchasesPaused`). Reverts `PauseCooldown` until 7 days after the last pause by the Endorsers ended.

#### **proposeLimit(limit, value)** / **voteOnLimit(number)**

* The E-CEO proposes, the Endorsers approve; both not during a handover. `limit` is 0 (largest purchase, in whole dollars), 1 (time between purchases, in seconds) or 2 (most above the reference price, in basis points). Emits `LimitProposed`, `LimitVoted`, `LimitChanged`. Reverts `OnlyCeo`, `CeoHandoverFreeze`, `LimitOutOfRange`, `LimitProposalNotOpen`.

#### **setDao(dao)** / **purchaseAfterPayment()**

* `setDao`: deployer only, once, and only a DAO whose `buybackWallet` is this contract (`BuybackMismatch`). `purchaseAfterPayment`: only the contract itself (`OnlySelf`).

### **I. InvUsdToken**

* `transfer` and `transferFrom` between two addresses revert (`InvalidExchangeRecipient`); only the DAO mints and burns (`mint`, `burnFrom`; `OnlyDao`). `transferOwnership` (owner only, non-zero) emits `OwnershipTransferred`.

## **II. Read Functions (View-Only)**

### **A. INVTRON_DAO**

* **getVotes(addr)** / **getPastVotes(addr, block)**: both return the balance.
* **balanceAge(addr)**: weighted-average acquisition timestamp.
* **freeHeadroomTokens(addr)**: transferable balance (balance minus the largest active lock). **freeTokensForCeo(addr)** and **freeTokensForFunding(addr)**: balance minus the active lock of that type.
* **tokenUnlockTimeForCeoVote / tokenUnlockTimeForFundingVote / lockedBalanceForCeoVote / lockedBalanceForFundingVote (addr)**: vote lock state. **governanceLock(addr)**: the Endorser bar or candidate holding. **supportLockedUntil(candidate)**, **endorserVotedAt(addr)**: support lock. **getTotalTokensLocked()** / **totalLockedTokens** and **getCirculatingSupply()** count vote locks only. **recentVoteTimestamps(addr)**.
* **endorserVotes(addr)**, **endorserSupport(candidate)**, **endorserVoterWeight(addr)**, **supportsOf(list)**, **balancesOf(list)**.
* **votingDelegate(addr)** / **getDelegate(addr)**, **nonces(addr)**, **eip712Domain()**, **isNonVoting(addr)**.
* **getLatestUsdPrice()**: current TWAP (18 decimals). **previewTwap(feed)**. **lastPrice()**, **lastPriceAt()**, **maxPriceAge()**.
* **pendingFeed()**, **pendingFeedProposedAt()**, **pendingFeedEmergency()**, **pendingFeedByEndorsers()**, **pendingFeedActivationDeadline()**, **nextFeedProposalAt()**, **feedProposalNonce()**. A lapsed proposal still shows in `pendingFeed()` until a call clears it.
* **getExchangeState(requestId)**: `(limit, exchanged, lastDay, remaining)`. `limit` is the one in force now (0 before the request is executed). `exchanged` is the amount converted in the last 24 to 25 hours (the window counts whole-hour slots); `lastDay` is the timestamp of the latest conversion (0 if none). **dailyLimitPercent()**, **exchangeBraked(requestId)**, **outstandingInvUsd()**.
* **conversionCapacity()**: `(outstanding, invNeeded, capRemaining)`: INV-USD still to convert, the INV it needs at the current TWAP (`type(uint256).max` if the feed cannot be read while INV-USD is outstanding), and the cap left this year.
* **yearlyMintState()**: `(year, minted, remaining)`. **yearlyMintCapBps()**, **deployedAt()**, **INITIAL_SUPPLY()**, **conversionFeeBps()**.
* **buybackReferencePrice()**: the lower of the TWAP and the latest round, 18 decimals. Reverts when `getLatestUsdPrice` does.
* **treasuryOwner()**, **buybackWallet()** (the `BuybackManager`), **invUsdToken()**, **whitelistManager()**, **fundingManager()**, **governance()**.
* Constants and settings listed above, plus **FUNDING_REQUEST_FEE**.
* ERC-20: **name**, **symbol**, **decimals**, **totalSupply**, **balanceOf**, **allowance**.

### **B. GovernanceManager**

* **currentCeo()**, **electedCeo()**, **ceoSeat()**, **electedCeoTimestamp()**, **ceoStatus(addr)** (None 0, Nominated 1, Elected 2, Active 3), **ceoTerm()**.
* **ceoApplications(id)**: `(applicant, endorserVotes, userVotesFor, userVotesAgainst, deadline, status)`. `endorserVotes` is the count at the last Endorser vote. **ceoApplicationDeadline(id)**: use this for a Pending application. **activeCeoElection()**, **activeCeoApplication(addr)**, **nextCeoApplicationId()**.
* **ceoEndorsersVoted(id, addr)**, **ceoUsersVoted(id, addr)**, **ceoVoterCount(id)**, **ceoExtensionUsed(id)**, **ceoApplicationEpoch(id)**, **electionEpoch()**, **ceoVerifiedUntil(addr)**, **ceoHoldingInv(addr)**.
* **ceoRemovalVotesCounted()**, **ceoRemovalVoted(term, addr)**, **electedCeoVoidVotesCounted()**, **electedCeoVoidVoted(epoch, addr)**.
* **isEndorser(addr)**, **isEligibleEndorser(addr)**, **eligibleEndorserCount()**, **endorserBarInv(addr)**, **activeEndorserList()**, **endorserCandidates(addr)** `(registered, active)`, **nextSeatAt()**, **rolesOf(addr)**, **fundingEndorsersVoted(requestId, addr)**.
* **feedTally()**, **pendingFeedCancelVotes()**, **feedProposalVoted / feedProposalVotesCounted**, **vacancyVerifierVoted / vacancyVerifierVotesCounted**, **revocationCancelVoted / revocationCancelVotesCounted**, **exchangeBrakeOpen / exchangeBrakeVoted / exchangeBrakeVotesCounted**, **buybackEndorsersVoted(number, addr)** and **buybackVotesCounted(number)** (for filings, limit proposals and pause votes).
* **releasePause(since)**: `(paused, pausedNow)`: the time since `since` in which no E-CEO could act.
* **dao()**, **deployer()**, **whitelistManager()**, and the settings and constants above, with **CEO_APPLICATION_FEE**, **ENDORSER_APPLICATION_FEE**, **CEO_REQUIRED_BALANCE_USD**, **ENDORSER_REQUIRED_BALANCE_USD**.

### **C. FundingManagerContract**

* **fundingRequests(id)**: the full request: `proposer`, `details` (with `agreementHash`), `amount` (soft cap), `deadline`, `status`, `endorserVotes`, `userVotesFor`, `userVotesAgainst`, `ceoApproved`. **fundingStatus(id)**, **fundingAmount(id)**, **proposerOf(id)**, **nextFundingRequestId()**, **fundingRejected(id)**, **dailyLimitPercentOf(id)** (the daily conversion limit the request took at submission, in percent; 0 for an id that does not exist).
* **raisedAmount(id)**: for minus against, clamped to the hard cap (USD, 6 decimals). Final once the deadline (including extensions) has passed.
* **forVoterCount(id)**, **totalVoterCount(id)**, **extensionUsed(id)**, **lateCutReference(id)**.
* **fundingEndorsersVoted(id, addr)**, **fundingUsersVoted(id, addr)** (a ballot, or cast one for a holder), **fundingUserVoteChoice(id, holder)** (meaningful only if **hasBallot(id, holder)**), **votingPowerAtVote**, **delegateePowerAtVote**, **delegateAtVote**, **priceAtVote**, **rewardShareAtVote**, **rewardClaimed**, **ownPowerHolder(id, delegate)**, **delegateRewardClaimed(id, delegate)**.
* **getVotingReward(id, voter)**: what `claimReward` pays the holder (0 if the ballot is not paid or the request is not final). It stays the same after the claim; check `rewardClaimed`. **getDelegateReward(id, delegate)**: what `claimDelegateReward` pays.
* **dao()**, **governance()**, **deployer()**, and the settings and constants above.

### **D. WhitelistManager**

* **isVerified(wallet, role)**: true if the wallet's record holds a bit of `role` that counts now. **verificationExpiry(wallet, role)**: the expiry of such a record, or 0. A pending revocation does not shorten it.
* **getVerification(wallet)**: `(roles, expiresAt, verifier, commitment, verifierEpoch)`, the stored record. No personal data.
* **pendingRevocation(wallet)**: when the pending revocation takes effect, or 0.
* **isVerifier(addr)** / **isAccessLogger(addr)**: appointed in the current E-CEO term. **verifierEpoch(addr)**, **verifierTerm(addr)**, **loggerTerm(addr)**.
* **profileHash(addr)**, **accessLogRoot(requestId)**, **MAX_VERIFICATION_PERIOD()**, **REVOCATION_DELAY()**, **ROLE_FOUNDER / ROLE_ENDORSER / ROLE_CEO**, **dao()**, **governance()**, **deployer()**.

### **E. BuybackManager**

* **getFiling(number)**: `(filing, status, deadline)`. `status` is the present one, also when nobody has recorded an expiry; use it instead of `filing.status`. `deadline` is the end of the present step (0 if none). It keeps moving while no E-CEO can act on an endorsed filing. `filing` has `requestId`, `amount`, `left` (paid, not spent yet), `invBurned`, `evidenceHash`, `filer`, `byCeo`, `last`, `status`, `filedAt`, `endorsedAt`, `confirmedAt`, `paidAt`.
* **requestReport(requestId)**: `(funded, totals)`. `funded` is the raised amount in USD with 6 decimals (0 unless Executed); `totals` has `paidIn`, `spent`, `invBurned`, `firstPaidAt`, `lastPaidAt`, `closedAt` (0 while open).
* **purchaseStatus()**: `(blocked, movesGuard, number, size, refPrice, expectedInv, minInv)` of the next purchase. With `PriceJump` and `movesGuard` true, `buyBack` is worth calling although it buys nothing.
* **waiting()**: paid money not spent yet. **nextPurchaseAt()**, **lastPurchaseAt()**, **pausedUntil()**, **ceoPausedUntil()**, **endorserPausedUntil()**, **pauseVote()**, **pauseVoteEndsAt()**.
* **guardPrice()**, **guardPriceAt()**, **guardPriceLimit()**: the jump guard.
* **limitProposals(number)**: `(limit, value, term, deadline, done)`. **limitProposalOpen(number)**, **latestLimitProposal(limit)**, **latestFiling(requestId, byCeo)**, **nextNumber()**.
* **stablecoin()**, **factory()**, **dao()**, **governance()**, **fundingManager()**, **deployer()**, and the constants and limits above.

### **F. InvUsdToken**

* **owner()**, **name**, **symbol**, **decimals**, **totalSupply**, **balanceOf**, **allowance**.

## Statuses

Applications and funding requests: `Pending 0`, `Active 1`, `Succeeded 2` (E-CEO applications only), `Defeated 3`, `Executed 4`, `Vetoed 5`.

Payment filings: `None 0` (no such filing), `Pending 1` (waits for the Endorsers), `Endorsed 2` (waits for the E-CEO), `Confirmed 3` (can be paid), `Paid 4`, `Closed 5` (last filing with the amount zero, confirmed), `Rejected 6`, `Expired 7`, `Overdue 8` (can still be paid).

Reasons why no purchase can run (`PurchaseBlocked`): `None 0`, `NothingWaiting 1`, `Paused 2`, `TooSoon 3`, `NoValidPrice 4`, `PriceJump 5`, `NoPool 6`, `PoolTooThin 7`, `PriceTooHigh 8`. It is the first one that applies, in this order.

## Events

* DAO: `Exchanged(requestId, user, invUsdAmount, invAmount)`, `ConversionFee`, `DailyLimitSet`, `DailyLimitPercentSet`, `BuybackBurned`, `FeePaid(payer, treasury, toTreasury, burned)`, `TreasuryOwnerSet`, `PriceFeedProposed`, `PriceFeedProposalCancelled`, `PriceFeedProposalLapsed`, `PriceFeedProposalDropped`, `PriceFeedActivated`, `EndorserVoteChanged`, `VotingPowerDelegated`, `VotingDelegateRevoked`, `NonVotingWalletListed`, plus ERC-20 `Transfer` and `Approval`.
* GovernanceManager: `CeoApplicationCreated`, `ProposalStatusUpdated`, `Voted`, `CeoDeadlineExtended`, `CeoChanged`, `ElectedCeoVoided`, `ElectedCeoVoidedByEndorsers`, `ElectedCeoVoidVoted`, `ElectedCeoVoidVoteWithdrawn`, `CeoRemovalVoted`, `CeoRemovalVoteWithdrawn`, `CeoRemoved`, `EndorserCandidateRegistered`, `EndorserChallengeSuccess`, `InitialEndorserSeated`, `EndorserRenounced`, `VacancyVerifierVoted`, `RevocationCancelVoted`, `FeedProposalVoted`, `ExchangeBrakeOpened`, `ExchangeBrakeVoted`, `DaoSet`.
* Funding manager: `FundingRequestCreated`, `ProposalStatusUpdated`, `Voted`, `FundingDeadlineExtended`, `FundingRequestApproved`, `FundingRequestRejected`, `RewardClaimed`, `DaoSet`.
* BuybackManager: `PaymentFiled`, `FilingVoted`, `FilingEndorsed`, `FilingConfirmed`, `FilingRejected`, `FilingExpired`, `FilingPaid`, `RequestClosed`, `BuybackPurchase(number, requestId, stablecoinSpent, invBurned, refPrice, moneyLeft)`, `GuardPriceMoved`, `PurchasesPaused`, `PauseVoteOpened`, `PauseVoted`, `LimitProposed`, `LimitVoted`, `LimitChanged`, `DaoSet`.
* Whitelist: `VerifierSet`, `AccessLoggerSet`, `VerificationRecorded`, `VerificationRevoked`, `VerificationRevocationScheduled`, `VerificationRevocationCancelled`, `ProfileSet`, `AccessLogAnchored`, `DaoSet`.
* INV-USD: `OwnershipTransferred`, `Transfer`, `Approval`.

An `ElectedCeoVoided` that comes with `ElectedCeoVoidedByEndorsers` is an Endorser decision; alone it means the verification lapsed. A transaction sent to `GovernanceManager` can also emit events of the DAO (for example `VotingDelegateRevoked`, `PriceFeedProposed`, `DailyLimitSet`) or of the whitelist.

## Errors

Errors are custom errors, listed with the functions above. A call to one contract can fail with an error of another: for example `TokensLocked`, `FeeNeedsUnlockedTokens`, `NotAuthorizedDelegate`, `NonVotingWallet` or `SupportLockActive` from the DAO through a `GovernanceManager` or funding call, and `OnlyEndorser` or `EndorserNotEligible` from `GovernanceManager` through a funding call. Decode errors with all the ABIs. Price reads can fail with `OracleStale`, `OraclePriceInvalid` or `OracleDecimalsTooLarge`. Fees and transfers can also fail with the OpenZeppelin errors `ERC20InsufficientBalance` and `ERC20InsufficientAllowance`, and a malformed proxy signature with an `ECDSAInvalidSignature...` error.
