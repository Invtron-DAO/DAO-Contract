//libraries/PriceLib.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AggregatorV3Interface} from "../interfaces/AggregatorV3Interface.sol";
import "./Errors.sol";

library PriceLib {
    uint256 internal constant TWAP_WINDOW = 1 hours;
    uint256 internal constant MAX_ROUNDS = 24;

    /// @notice Time-weighted average price over the last TWAP_WINDOW, scaled to 18 decimals.
    /// @dev Walks back from the latest round with getRoundData. Each answer is weighted by the time
    ///      it was the live price inside the window. The round that was live at the window start is
    ///      included for its clipped share. The walk stops at the window start, after MAX_ROUNDS
    ///      rounds, at a phase boundary (aggregator round <= 1), or at missing/invalid data; the
    ///      average is then taken over the time covered. The latest round must be no older than maxPriceAge.
    ///      Also returns the number of seconds of the window that the walk covered.
    function getTwap(AggregatorV3Interface feed, uint256 maxPriceAge) internal view returns (int, uint256) {
        (uint80 roundId, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        if (updatedAt == 0 || block.timestamp - updatedAt > maxPriceAge) revert Errors.OracleStale();
        if (answer <= 0) revert Errors.OraclePriceInvalid();
        int256 latestAnswer = answer;

        uint256 start = block.timestamp > TWAP_WINDOW ? block.timestamp - TWAP_WINDOW : 0;
        uint256 end = block.timestamp; // end of the current round's live segment
        uint256 weightedSum;
        uint256 coveredTime;

        for (uint256 reads = 1; ; ++reads) {
            uint256 segStart = updatedAt > start ? updatedAt : start;
            uint256 dt = end - segStart;
            weightedSum += uint256(answer) * dt;
            coveredTime += dt;

            if (updatedAt <= start || reads >= MAX_ROUNDS || uint64(roundId) <= 1) break;

            try feed.getRoundData(roundId - 1) returns (
                uint80,
                int256 prevAnswer,
                uint256,
                uint256 prevUpdatedAt,
                uint80
            ) {
                if (prevAnswer <= 0 || prevUpdatedAt == 0 || prevUpdatedAt > updatedAt) break;
                end = updatedAt;
                roundId -= 1;
                answer = prevAnswer;
                updatedAt = prevUpdatedAt;
            } catch {
                break;
            }
        }

        int256 twap = coveredTime == 0 ? latestAnswer : int256(weightedSum / coveredTime);
        return (_scale(feed, twap), coveredTime);
    }

    /// @notice The latest round's price, scaled to 18 decimals. It checks nothing: call getTwap first, which rejects a
    ///         stale or non-positive latest round.
    function getLatest(AggregatorV3Interface feed) internal view returns (int) {
        (, int256 answer, , , ) = feed.latestRoundData();
        return _scale(feed, answer);
    }

    function _scale(AggregatorV3Interface feed, int256 price) private view returns (int) {
        uint8 feedDecimals = feed.decimals();
        if (feedDecimals > 18) revert Errors.OracleDecimalsTooLarge();
        return price * int(10 ** (18 - feedDecimals));
    }
}
