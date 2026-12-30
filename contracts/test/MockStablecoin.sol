// contracts/test/MockStablecoin.sol (test only, never deploy)
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test stablecoin with 6 decimals by default. It can take a cut of every transfer, stop all transfers like a
///         paused USDC, and call another contract during a transfer (re-entry tests).
contract MockStablecoin is ERC20 {
    uint8 private immutable _decimals;
    uint256 public cutBps;
    bool public frozen;
    address public hookTarget;
    bytes public hookData;
    bool public hookSucceeded;
    bytes public hookResult;

    constructor(uint8 decimals_) ERC20("Mock USD", "mUSD") {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setCutBps(uint256 bps) external {
        cutBps = bps;
    }

    function setFrozen(bool value) external {
        frozen = value;
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
    }

    function _update(address from, address to, uint256 amount) internal override {
        require(!frozen, "frozen");
        uint256 cut = from == address(0) || to == address(0) ? 0 : (amount * cutBps) / 10000;
        super._update(from, to, amount - cut);
        if (cut != 0) super._update(from, address(0), cut);
        address target = hookTarget;
        if (target != address(0)) {
            hookTarget = address(0); // once
            (hookSucceeded, hookResult) = target.call(hookData);
        }
    }
}
