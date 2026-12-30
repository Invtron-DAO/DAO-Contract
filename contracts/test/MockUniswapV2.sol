// contracts/test/MockUniswapV2.sol (test only, never deploy)
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Test pool with the price rule of Uniswap v2 (constant product, 0.3% fee) and no liquidity tokens: send tokens
///         to it and call sync. The real contracts are used in the mainnet fork test.
contract MockUniswapV2Pair {
    address public immutable token0;
    address public immutable token1;
    uint112 private _reserve0;
    uint112 private _reserve1;
    /// @dev Share of the output that a swap keeps back, in bps, to test the check of what really arrived.
    uint256 public shortBps;

    constructor(address a, address b) {
        token0 = a;
        token1 = b;
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (_reserve0, _reserve1, uint32(block.timestamp));
    }

    function sync() public {
        _reserve0 = uint112(IERC20(token0).balanceOf(address(this)));
        _reserve1 = uint112(IERC20(token1).balanceOf(address(this)));
    }

    function setShortBps(uint256 bps) external {
        shortBps = bps;
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata) external {
        require(amount0Out > 0 || amount1Out > 0, "UniswapV2: INSUFFICIENT_OUTPUT_AMOUNT");
        require(amount0Out < _reserve0 && amount1Out < _reserve1, "UniswapV2: INSUFFICIENT_LIQUIDITY");
        uint256 k = uint256(_reserve0) * _reserve1;
        if (amount0Out > 0) IERC20(token0).transfer(to, (amount0Out * (10000 - shortBps)) / 10000);
        if (amount1Out > 0) IERC20(token1).transfer(to, (amount1Out * (10000 - shortBps)) / 10000);
        uint256 balance0 = IERC20(token0).balanceOf(address(this));
        uint256 balance1 = IERC20(token1).balanceOf(address(this));
        uint256 in0 = balance0 > _reserve0 - amount0Out ? balance0 - (_reserve0 - amount0Out) : 0;
        uint256 in1 = balance1 > _reserve1 - amount1Out ? balance1 - (_reserve1 - amount1Out) : 0;
        require(in0 > 0 || in1 > 0, "UniswapV2: INSUFFICIENT_INPUT_AMOUNT");
        require((balance0 * 1000 - in0 * 3) * (balance1 * 1000 - in1 * 3) >= k * 1000 ** 2, "UniswapV2: K");
        sync();
    }
}

contract MockUniswapV2Factory {
    mapping(address => mapping(address => address)) public getPair;

    function createPair(address a, address b) external returns (address pair) {
        require(getPair[a][b] == address(0), "UniswapV2: PAIR_EXISTS");
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        pair = address(new MockUniswapV2Pair(t0, t1));
        getPair[a][b] = pair;
        getPair[b][a] = pair;
    }
}
