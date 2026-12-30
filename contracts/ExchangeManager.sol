//ExchangeManager.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/AggregatorV3Interface.sol";
import "./InvUsdToken.sol";
import "./interfaces/IGovernanceManager.sol";
import "./interfaces/IFundingManager.sol";
import "./libraries/Errors.sol";
import "./libraries/PriceLib.sol";
import "./libraries/EventLib.sol";
import "./libraries/FundingLib.sol";
import "./libraries/ProposalLib.sol";

/// @title ExchangeManager
/// @notice Handles INV-USD exchange limits and conversion logic.
abstract contract ExchangeManager is ReentrancyGuard {
    /// @notice E-CEO elections and the Endorser board; the source of truth for both.
    IGovernanceManager public immutable governance;

    constructor(address _governance) {
        governance = IGovernanceManager(_governance);
    }

    function _onlyCeoNoHandover() internal view {
        (address ceo, address elected) = governance.ceoSeat();
        if (msg.sender != ceo) revert Errors.OnlyCeo();
        if (elected != address(0)) revert Errors.CeoHandoverFreeze();
    }

    /// @dev E-CEO only, and not while a successor is Elected (handover freeze).
    modifier onlyCeoNoHandover() {
        _onlyCeoNoHandover();
        _;
    }

    InvUsdToken public invUsdToken;
    AggregatorV3Interface internal priceFeed;
    IFundingManager public fundingManager;
    /// @notice Oldest accepted age (seconds) of the latest feed round; set at deployment.
    uint256 public maxPriceAge;
    /// @notice Minimum seconds of the TWAP window that must be covered by feed rounds for a conversion.
    uint256 public constant MIN_TWAP_COVERAGE = 30 minutes;

    // --- Yearly inflation cap ---
    /// @notice INV minted at deployment (1 billion, 18 decimals); the yearly cap is a share of it.
    uint256 public constant INITIAL_SUPPLY = 1_000_000_000 * 1e18;
    /// @notice Most INV that may be minted after deployment in one 365-day year, in bps of INITIAL_SUPPLY.
    uint256 public yearlyMintCapBps;
    /// @notice Deployment time; mint years are 365-day periods counted from it.
    uint256 public deployedAt;
    mapping(uint256 => uint256) internal mintedInYear;

    /// @notice Share of INV minted by a conversion that goes to the treasury, in bps (max 1000).
    uint256 public conversionFeeBps;
    uint256 public constant MAX_CONVERSION_FEE_BPS = 1000;

    /// @notice Current mint year, INV minted in it and the allowance left.
    /// @dev Counts conversions (INV-USD to INV) and PoDD rewards. The initial supply is not counted.
    function yearlyMintState() public view returns (uint256 year, uint256 minted, uint256 remaining) {
        year = (block.timestamp - deployedAt) / 365 days;
        minted = mintedInYear[year];
        uint256 cap = (INITIAL_SUPPLY * yearlyMintCapBps) / 10000;
        remaining = cap > minted ? cap - minted : 0;
    }

    /// @dev Mint new INV against the current year's allowance; reverts InflationCapReached beyond it.
    function _mintCapped(address to, uint256 amount) internal {
        _countMint(amount);
        _mintRaw(to, amount);
    }

    /// @dev Count `amount` against the current year's allowance; reverts InflationCapReached beyond it.
    function _countMint(uint256 amount) private {
        (uint256 year, uint256 minted, uint256 remaining) = yearlyMintState();
        if (amount > remaining) revert Errors.InflationCapReached();
        mintedInYear[year] = minted + amount;
    }

    /// @dev Receiver of the conversion fee (the treasury owner), implemented by the composing contract.
    function _feeRecipient() internal view virtual returns (address);

    /// @dev Lowest INV/USD price (18 decimals) a conversion accepts (MIN_VALID_PRICE of the composing contract).
    function _minPrice() internal view virtual returns (uint256);

    /// @dev Raw mint hook implemented by the composing contract; call only through _mintCapped.
    function _mintRaw(address to, uint256 amount) internal virtual;

    // --- Price Guard ---
    /// @notice The guard's reference price: set at deployment and by a feed activation, and moved by a conversion
    ///         at most once per PRICE_REFERENCE_INTERVAL.
    int public lastPrice;
    /// @notice Timestamp at which lastPrice was set; the allowed deviation widens with its age.
    uint256 public lastPriceAt;
    uint256 public constant MAX_PRICE_DEVIATION_BPS = 1000; // 10%
    /// @notice Youngest age at which a conversion may replace the reference price, so that conversions in quick
    ///         succession cannot walk it.
    uint256 public constant PRICE_REFERENCE_INTERVAL = 1 days;
    /// @notice Starting value of dailyLimitPercent.
    uint256 public constant DEFAULT_DAILY_LIMIT_PERCENT = 10;
    /// @notice Daily conversion limit, in percent of the funded amount, that a request takes when it is submitted. A
    ///         request keeps the one it took (FundingManagerContract.dailyLimitPercentOf): only the brake
    ///         (exchangeBraked) changes its limit.
    uint256 public dailyLimitPercent = DEFAULT_DAILY_LIMIT_PERCENT;
    /// @notice True while the E-CEO and the Endorsers hold a request's daily limit at 1% of its funded amount.
    mapping(uint256 => bool) public exchangeBraked;

    // --- State Variables for Exchange Limits ---
    mapping(uint256 => uint256) internal dailyExchangeLimit;
    /// @dev request id => hour index (timestamp / 1 hours) => INV-USD converted in that hour.
    mapping(uint256 => mapping(uint256 => uint256)) internal exchangedInHour;
    mapping(uint256 => uint256) internal lastExchangeDay;
    mapping(uint256 => uint256) internal remainingToExchange;
    mapping(uint256 => uint256) internal fundedAmount;
    /// @notice INV-USD still to be converted, over all executed requests (the sum of their remaining amounts).
    uint256 public outstandingInvUsd;

    /// @notice Set the daily conversion limit for requests submitted from now on (E-CEO only, not during a handover).
    ///         Requests already submitted keep theirs.
    /// @param percent Share of the funded amount convertible per day, 1 to 100.
    function setDailyLimitPercent(uint256 percent) external onlyCeoNoHandover {
        if (percent == 0 || percent > 100) revert Errors.InvalidPercent();
        dailyLimitPercent = percent;
        emit EventLib.DailyLimitPercentSet(percent);
    }

    /// @dev The daily limit of an executed request now: 1% of the funded amount while braked, else its own.
    function _dailyLimit(uint256 requestId) internal view returns (uint256) {
        return exchangeBraked[requestId] ? fundedAmount[requestId] / 100 : dailyExchangeLimit[requestId];
    }

    /// @notice The INV-USD waiting to be converted against what the yearly cap still allows. Releases are not blocked
    ///         when it needs more.
    /// @return outstanding INV-USD still to be converted (outstandingInvUsd).
    /// @return invNeeded INV that converting all of it would mint (conversion fee included) at the current feed TWAP,
    ///         whether or not a conversion would accept that price. type(uint256).max when the feed cannot be read and
    ///         `outstanding` is not 0.
    /// @return capRemaining INV that can still be minted this year (yearlyMintState), shared with PoDD rewards.
    function conversionCapacity()
        external
        view
        returns (uint256 outstanding, uint256 invNeeded, uint256 capRemaining)
    {
        outstanding = outstandingInvUsd;
        if (outstanding != 0) {
            (bool ok, int price) = _tryCurrentPrice();
            invNeeded = ok && price > 0 ? (outstanding * 1e18) / uint256(price) : type(uint256).max;
        }
        (, , capRemaining) = yearlyMintState();
    }

    /// @notice Fetch exchange parameters for a funding request in a single call.
    /// @param requestId Identifier of the funding request.
    /// @return limit Daily exchange cap for the request.
    /// @return exchanged INV-USD converted in the sliding window (the last 24 hours, counted in whole hour slots, so up to 25 hours back).
    /// @return lastDay Timestamp of the latest conversion (0 if none yet).
    /// @return remaining INV-USD still available for exchange.
    function getExchangeState(uint256 requestId)
        external
        view
        returns (
            uint256 limit,
            uint256 exchanged,
            uint256 lastDay,
            uint256 remaining
        )
    {
        limit = _dailyLimit(requestId);
        lastDay = lastExchangeDay[requestId];
        exchanged = _exchangedInWindow(requestId);
        remaining = remainingToExchange[requestId];
    }

    /// @dev Sum of the hour slots h-24..h. Any 24-hour span touches at most these 25 slots, so
    ///      no 24-hour span can hold more than the limit; the cost is a window of up to 25 hours.
    function _exchangedInWindow(uint256 requestId) internal view returns (uint256 sum) {
        uint256 h = block.timestamp / 1 hours;
        uint256 from = h > 24 ? h - 24 : 0;
        for (uint256 i = from; i <= h; ++i) sum += exchangedInHour[requestId][i];
    }

    /// @dev Hooks that allow the composing contract to expose core DAO state (vesting removed)
    function _totalSupply() internal view virtual returns (uint256);
    function _getTotalTokensLocked() internal view virtual returns (uint256);

    /// @dev INV/USD price (18 decimals) used everywhere in the DAO: the 1-hour TWAP of the feed.
    ///      A single internal entry point keeps the TWAP loop compiled into the DAO only once.
    function _invUsdPrice() internal view returns (int price) {
        (price, ) = _twapWithCoverage();
    }

    /// @dev The one place the TWAP loop is compiled: price plus the seconds of the window it covered.
    function _twapWithCoverage() internal view returns (int, uint256) {
        return PriceLib.getTwap(priceFeed, maxPriceAge);
    }

    // --- Price feed swap (timelocked, two paths) ---
    uint256 public constant FEED_NORMAL_DELAY = 72 hours;
    uint256 public constant FEED_EMERGENCY_DELAY = 7 days;
    /// @notice How long after its delay a proposal can be activated; after that it has lapsed.
    uint256 public constant FEED_ACTIVATION_WINDOW = 7 days;

    /// @notice The pending feed swap (feed == address(0) when none).
    address public pendingFeed;
    /// @notice Time the pending feed was proposed.
    uint64 public pendingFeedProposedAt;
    /// @notice True when the proposal was classified as an emergency swap (7-day delay).
    bool public pendingFeedEmergency;
    /// @notice True when the Endorsers made the pending proposal (GovernanceManager.voteToProposeFeed): the E-CEO can
    ///         neither replace it nor does the end of a term drop it.
    bool public pendingFeedByEndorsers;
    /// @notice Earliest time the E-CEO may propose a feed again (72 hours after its last proposal or after the
    ///         last Endorser cancellation of a proposal, whichever is later; reset when a new E-CEO is activated).
    uint64 public nextFeedProposalAt;
    /// @notice Rises with every feed proposal; GovernanceManager keys the cancel votes by it.
    uint256 public feedProposalNonce;

    /// @notice TWAP of any feed, 18 decimals. Used by the DAO to probe feeds with try/catch.
    function previewTwap(address feed) external view returns (int price) {
        (price, ) = PriceLib.getTwap(AggregatorV3Interface(feed), maxPriceAge);
    }

    /// @dev Time the delay of the pending proposal ends.
    function _feedReadyAt() private view returns (uint256) {
        return pendingFeedProposedAt + (pendingFeedEmergency ? FEED_EMERGENCY_DELAY : FEED_NORMAL_DELAY);
    }

    /// @notice Latest time the pending proposal can be activated (inclusive); 0 when none is pending. A proposal
    ///         past this time has lapsed, although pendingFeed still shows it until a call clears it.
    function pendingFeedActivationDeadline() public view returns (uint256) {
        if (pendingFeed == address(0)) return 0;
        return _feedReadyAt() + FEED_ACTIVATION_WINDOW;
    }

    /// @dev Clear the pending proposal if it has lapsed. The proposal cooldown is left as it is.
    function _lapseFeed(address feed) private returns (bool) {
        if (block.timestamp <= pendingFeedActivationDeadline()) return false;
        _clearPendingFeed();
        emit EventLib.PriceFeedProposalLapsed(feed);
        return true;
    }

    /// @dev True when `a` is within MAX_PRICE_DEVIATION_BPS of `b`.
    function _within(int a, int b) private pure returns (bool) {
        uint256 diff = a > b ? uint256(a - b) : uint256(b - a);
        return diff * 10000 <= uint256(b) * MAX_PRICE_DEVIATION_BPS;
    }

    /// @dev Current feed TWAP, or (false) when the current feed is dead, stale, zero or reverting.
    function _tryCurrentPrice() internal view returns (bool ok, int price) {
        try this.previewTwap(address(priceFeed)) returns (int p) {
            return (true, p);
        } catch {
            return (false, 0);
        }
    }

    /// @notice Propose a new Chainlink price feed (E-CEO only). Replaces any pending proposal and restarts the delay.
    /// @dev Reverts with FeedProposalCooldown until 72 hours have passed since the last proposal and since the last
    ///      Endorser cancellation (see nextFeedProposalAt). Reverts with FeedProposalPending while a proposal of the
    ///      Endorsers is pending and has not lapsed.
    /// NORMAL (72h) when the current feed is healthy and the new TWAP is within 10% of it; otherwise EMERGENCY (7 days).
    ///      Endorsers may cancel (GovernanceManager.cancelPriceFeed); anyone activates with activatePriceFeed, from the
    ///      end of the delay until FEED_ACTIVATION_WINDOW (7 days) later.
    /// @param newFeed Address of the new price feed contract (decimals <= 18, valid TWAP now).
    function proposePriceFeed(address newFeed) external onlyCeoNoHandover {
        if (block.timestamp < nextFeedProposalAt) revert Errors.FeedProposalCooldown();
        if (pendingFeedByEndorsers && block.timestamp <= pendingFeedActivationDeadline()) {
            revert Errors.FeedProposalPending();
        }
        int newPrice = _newFeedPrice(newFeed);
        (bool ok, int oldPrice) = _tryCurrentPrice();
        bool emergency = !(ok && _within(newPrice, oldPrice));
        nextFeedProposalAt = uint64(block.timestamp + FEED_NORMAL_DELAY);
        _setPendingFeed(newFeed, newPrice, emergency, false);
    }

    /// @dev The TWAP of a feed about to be proposed: the address must be set and the feed readable.
    function _newFeedPrice(address newFeed) private view returns (int price) {
        if (newFeed == address(0)) revert Errors.InvalidFeedAddress();
        (price, ) = PriceLib.getTwap(AggregatorV3Interface(newFeed), maxPriceAge);
    }

    function _setPendingFeed(address newFeed, int newPrice, bool emergency, bool byEndorsers) private {
        pendingFeed = newFeed;
        pendingFeedProposedAt = uint64(block.timestamp);
        pendingFeedEmergency = emergency;
        pendingFeedByEndorsers = byEndorsers;
        ++feedProposalNonce;
        emit EventLib.PriceFeedProposed(newFeed, newPrice, emergency, _feedReadyAt());
    }

    /// @dev The Endorsers' proposal: always an emergency one, only when nothing is pending, and no E-CEO cooldown.
    function _proposeFeedByEndorsers(address newFeed) internal {
        if (pendingFeed != address(0)) revert Errors.FeedProposalPending();
        _setPendingFeed(newFeed, _newFeedPrice(newFeed), true, true);
    }

    /// @dev Drop the pending proposal as cancelled by the Endorser majority; the E-CEO waits before the next one.
    ///      A lapsed proposal is cleared as lapsed instead, with no new wait.
    function _cancelFeed(address feed, uint256 cancelVotes) internal {
        if (_lapseFeed(feed)) return;
        _clearPendingFeed();
        nextFeedProposalAt = uint64(block.timestamp + FEED_NORMAL_DELAY);
        emit EventLib.PriceFeedProposalCancelled(feed, cancelVotes);
    }

    function _clearPendingFeed() internal {
        delete pendingFeed;
        delete pendingFeedProposedAt;
        delete pendingFeedEmergency;
        delete pendingFeedByEndorsers;
    }

    /// @notice Activate the pending feed, from the end of its delay until FEED_ACTIVATION_WINDOW (7 days) later
    ///         (anyone may call).
    /// @dev Three outcomes clear the proposal without activating it and without reverting, so the clearing persists:
    ///      it has lapsed (PriceFeedProposalLapsed); the counted cancel votes are more than half of the eligible
    ///      Endorsers (PriceFeedProposalCancelled); or it was NORMAL and now fails the normal check, because the
    ///      current feed is dead or the two prices differ by more than 10% (PriceFeedProposalDropped).
    function activatePriceFeed() external {
        address feed = pendingFeed;
        if (feed == address(0)) revert Errors.NoPendingFeed();
        if (_lapseFeed(feed)) return;
        // Re-check the cancel majority: Endorsers may have lost eligibility since the votes were cast.
        (uint256 eligible, uint256 cancels) = governance.feedTally();
        if (cancels * 2 > eligible) {
            _cancelFeed(feed, cancels);
            return;
        }
        if (block.timestamp < _feedReadyAt()) revert Errors.FeedDelayNotElapsed();
        (int newPrice, ) = PriceLib.getTwap(AggregatorV3Interface(feed), maxPriceAge);
        if (!pendingFeedEmergency) {
            (bool ok, int oldPrice) = _tryCurrentPrice();
            if (!(ok && _within(newPrice, oldPrice))) {
                _clearPendingFeed();
                emit EventLib.PriceFeedProposalDropped(feed, newPrice);
                return;
            }
        }
        address old = address(priceFeed);
        priceFeed = AggregatorV3Interface(feed);
        lastPrice = newPrice;
        lastPriceAt = block.timestamp;
        _clearPendingFeed();
        emit EventLib.PriceFeedActivated(old, feed, newPrice);
    }

    // Note: legacy unswapped-accounting functions removed.

    /// @notice Exchange previously minted INV-USD back into INV governance tokens.
    /// @dev The TWAP must be at least MIN_VALID_PRICE (PriceBelowMinimum) and within 10% plus 10% per day since
    ///      lastPriceAt of lastPrice, both ways (PriceOutOfBounds). The amount must mint at least 1 wei of INV
    ///      (ZeroAmount). lastPrice and lastPriceAt move only if they are PRICE_REFERENCE_INTERVAL old or more.
    /// @param requestId The funding request being converted.
    /// @param invUsdAmount Amount of INV-USD to exchange.
    function exchangeInvUsdForInv(uint256 requestId, uint256 invUsdAmount) external nonReentrant {
        if (fundingManager.fundingStatus(requestId) != uint8(ProposalLib.ProposalStatus.Executed)) {
            revert Errors.FundingRequestNotExecuted();
        }
        if (msg.sender != fundingManager.proposerOf(requestId)) revert Errors.OnlyProposer();
        if (invUsdAmount == 0) revert Errors.ZeroAmount();
        uint256 limit = _dailyLimit(requestId);
        if (limit == 0) revert Errors.ExchangeDisabled();
        if (remainingToExchange[requestId] < invUsdAmount) revert Errors.AmountExceedsRemaining();

        // Sliding window: the total of the last 24 hours (hour slots) plus this amount may not pass the limit.
        if (_exchangedInWindow(requestId) + invUsdAmount > limit) {
            revert Errors.ExceedsDailyLimit();
        }

        (int currentPrice, uint256 covered) = _twapWithCoverage();
        if (covered < MIN_TWAP_COVERAGE) revert Errors.TwapCoverageTooLow();
        if (uint256(currentPrice) < _minPrice()) revert Errors.PriceBelowMinimum();
        if (lastPrice != 0) {
            uint256 diff = currentPrice > lastPrice
                ? uint256(currentPrice - lastPrice)
                : uint256(lastPrice - currentPrice);
            // Allowed deviation: 10% plus 10% per day since lastPriceAt (linear).
            uint256 allowedBps = MAX_PRICE_DEVIATION_BPS +
                (MAX_PRICE_DEVIATION_BPS * (block.timestamp - lastPriceAt)) / 1 days;
            if (diff * 10000 > uint256(lastPrice) * allowedBps) {
                revert Errors.PriceOutOfBounds();
            }
        }
        invUsdToken.burnFrom(msg.sender, invUsdAmount);
        uint256 invAmount = (invUsdAmount * 1e18) / uint256(currentPrice);
        if (invAmount == 0) revert Errors.ZeroAmount();
        // The fee is cut from invAmount, never minted on top; the whole amount counts once toward the yearly cap.
        _countMint(invAmount);
        uint256 fee = (invAmount * conversionFeeBps) / 10000;
        _mintRaw(msg.sender, invAmount - fee);
        if (fee != 0) {
            address treasury = _feeRecipient();
            _mintRaw(treasury, fee);
            emit EventLib.ConversionFee(requestId, treasury, fee);
        }
        exchangedInHour[requestId][block.timestamp / 1 hours] += invUsdAmount;
        lastExchangeDay[requestId] = block.timestamp;
        remainingToExchange[requestId] -= invUsdAmount;
        outstandingInvUsd -= invUsdAmount;
        if (block.timestamp - lastPriceAt >= PRICE_REFERENCE_INTERVAL) {
            lastPrice = currentPrice;
            lastPriceAt = block.timestamp;
        }
        emit EventLib.Exchanged(requestId, msg.sender, invUsdAmount, invAmount);
    }
}
