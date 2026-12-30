// contracts/test/MockV3Aggregator.sol (test only, never deploy)
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Test feed that keeps a round history like a Chainlink proxy:
///         roundId = (phaseId << 64) | aggregatorRound, aggregator rounds starting at 1 in each phase.
contract MockV3Aggregator {
    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    uint8 public decimals;
    uint16 public phaseId = 1;
    uint64 public aggregatorRound;
    uint80 public latestRound;
    /// @dev When true, latestRoundData reports roundId 0 (feeds without round ids).
    bool public zeroRoundIds;
    mapping(uint80 => Round) internal _rounds;

    constructor(uint8 _decimals, int256 answer_) {
        decimals = _decimals;
        _push(answer_, block.timestamp);
    }

    /// @notice Add a new round (kept for older tests).
    function setLatestData(int256 answer_, uint256 timestamp_) external {
        _push(answer_, timestamp_);
    }

    function pushRound(int256 answer_, uint256 updatedAt_) external {
        _push(answer_, updatedAt_);
    }

    /// @notice Start a new phase; the next pushed round is aggregator round 1 of it.
    function setPhase(uint16 newPhase) external {
        phaseId = newPhase;
        aggregatorRound = 0;
    }

    /// @notice Remove a round so getRoundData reverts for it.
    function clearRound(uint80 roundId) external {
        delete _rounds[roundId];
    }

    function setZeroRoundIds(bool value) external {
        zeroRoundIds = value;
    }

    function _push(int256 answer_, uint256 updatedAt_) internal {
        aggregatorRound += 1;
        latestRound = uint80((uint256(phaseId) << 64) | aggregatorRound);
        _rounds[latestRound] = Round(answer_, updatedAt_);
    }

    function description() external pure returns (string memory) {
        return "INV / USD (mock)";
    }

    function version() external pure returns (uint256) {
        return 4;
    }

    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Round memory r = _rounds[roundId];
        require(r.updatedAt != 0, "No data present");
        return (roundId, r.answer, r.updatedAt, r.updatedAt, roundId);
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Round memory r = _rounds[latestRound];
        uint80 id = zeroRoundIds ? 0 : latestRound;
        return (id, r.answer, r.updatedAt, r.updatedAt, id);
    }
}
