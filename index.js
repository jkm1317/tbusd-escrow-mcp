#!/usr/bin/env node

/**
 * TBUSD Escrow MCP Server
 *
 * Enables AI agents to create and manage trustless escrow payments.
 *
 * Environment variables:
 *   PRIVATE_KEY - Wallet private key for write operations (optional for read-only)
 *   RPC_URL - Base RPC URL (defaults to public endpoint)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ethers } from "ethers";

// Contract addresses on Base mainnet
const CONTRACTS = {
  factory: "0x1fFA195A86d7E7872EBC2D1d24899addD3f1eB8c",
  tbusd: "0x0d02E2E2a7ADaF2372ca0C69845c8b159A24a595"
};

// ABIs
const FACTORY_ABI = [
  "function createSimpleEscrow(address buyer, address seller, uint256 amount, uint8 releaseType, string description) returns (address)",
  "function createArbitratedEscrow(address buyer, address seller, uint256 amount, uint8 releaseType, uint8 arbitrationMode, address arbitrator, string description) returns (address)",
  "function createVestingEscrow(address buyer, address seller, uint256 amount, uint256[] vestingTimestamps, string description) returns (address)",
  "function getEscrowsByBuyer(address) view returns (address[])",
  "function getEscrowsBySeller(address) view returns (address[])",
  "function totalEscrows() view returns (uint256)"
];

const ESCROW_ABI = [
  "function buyer() view returns (address)",
  "function seller() view returns (address)",
  "function arbitrator() view returns (address)",
  "function totalAmount() view returns (uint256)",
  "function totalDeposited() view returns (uint256)",
  "function totalReleased() view returns (uint256)",
  "function description() view returns (string)",
  "function status() view returns (uint8)",
  "function releaseType() view returns (uint8)",
  "function buyerAcceptedTerms() view returns (bool)",
  "function sellerAcceptedTerms() view returns (bool)",
  "function arbitratorAcceptedRole() view returns (bool)",
  "function vestingEnabled() view returns (bool)",
  "function acceptTerms()",
  "function deposit()",
  "function buyerRelease()",
  "function buyerRefund()",
  "function sellerRelease()",
  "function sellerRefund()",
  "function approveRelease()",
  "function approveRefund()",
  "function raiseDispute()",
  "function cancel()"
];

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)"
];

// Status enum mapping
const STATUS_NAMES = ["PendingAcceptance", "AwaitingDeposit", "Funded", "Released", "Refunded", "Cancelled", "Disputed"];
const RELEASE_TYPE_NAMES = ["Mutual", "BuyerProtected", "SellerProtected"];

// Setup provider and wallet
const RPC_URL = process.env.RPC_URL || "https://mainnet.base.org";
const provider = new ethers.JsonRpcProvider(RPC_URL);

let wallet = null;
if (process.env.PRIVATE_KEY) {
  wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
}

// Helper to get signer or throw
function getSigner() {
  if (!wallet) {
    throw new Error("PRIVATE_KEY environment variable required for write operations");
  }
  return wallet;
}

// Tool implementations
async function createEscrow(args) {
  const signer = getSigner();
  const factory = new ethers.Contract(CONTRACTS.factory, FACTORY_ABI, signer);

  const amount = ethers.parseUnits(args.amount.toString(), 6);
  const releaseType = args.releaseType || 1; // Default: BuyerProtected

  const tx = await factory.createSimpleEscrow(
    args.buyer,
    args.seller,
    amount,
    releaseType,
    args.description || "AI Agent Escrow",
    { gasLimit: 5000000 }
  );

  const receipt = await tx.wait();
  const escrowAddress = "0x" + receipt.logs[0].topics[1].slice(26);

  return {
    success: true,
    escrowAddress,
    transactionHash: tx.hash,
    buyer: args.buyer,
    seller: args.seller,
    amount: args.amount,
    releaseType: RELEASE_TYPE_NAMES[releaseType]
  };
}

async function getEscrow(args) {
  const escrow = new ethers.Contract(args.address, ESCROW_ABI, provider);

  const [buyer, seller, arbitrator, amount, deposited, released, description, status, releaseType, buyerAccepted, sellerAccepted] = await Promise.all([
    escrow.buyer(),
    escrow.seller(),
    escrow.arbitrator(),
    escrow.totalAmount(),
    escrow.totalDeposited(),
    escrow.totalReleased(),
    escrow.description(),
    escrow.status(),
    escrow.releaseType(),
    escrow.buyerAcceptedTerms(),
    escrow.sellerAcceptedTerms()
  ]);

  return {
    address: args.address,
    buyer,
    seller,
    arbitrator: arbitrator === ethers.ZeroAddress ? null : arbitrator,
    amount: ethers.formatUnits(amount, 6),
    deposited: ethers.formatUnits(deposited, 6),
    released: ethers.formatUnits(released, 6),
    description,
    status: STATUS_NAMES[Number(status)],
    releaseType: RELEASE_TYPE_NAMES[Number(releaseType)],
    buyerAccepted,
    sellerAccepted
  };
}

async function listEscrows(args) {
  const factory = new ethers.Contract(CONTRACTS.factory, FACTORY_ABI, provider);

  const [asBuyer, asSeller] = await Promise.all([
    factory.getEscrowsByBuyer(args.address),
    factory.getEscrowsBySeller(args.address)
  ]);

  // Get details for each unique escrow
  const allAddresses = [...new Set([...asBuyer, ...asSeller])];

  const escrows = await Promise.all(
    allAddresses.map(async (addr) => {
      const escrow = new ethers.Contract(addr, ESCROW_ABI, provider);
      const [amount, status, description] = await Promise.all([
        escrow.totalAmount(),
        escrow.status(),
        escrow.description()
      ]);
      return {
        address: addr,
        amount: ethers.formatUnits(amount, 6),
        status: STATUS_NAMES[Number(status)],
        description,
        role: asBuyer.includes(addr) ? "buyer" : "seller"
      };
    })
  );

  return { address: args.address, escrows };
}

async function acceptTerms(args) {
  const signer = getSigner();
  const escrow = new ethers.Contract(args.address, ESCROW_ABI, signer);

  const tx = await escrow.acceptTerms({ gasLimit: 100000 });
  await tx.wait();

  return { success: true, transactionHash: tx.hash };
}

async function deposit(args) {
  const signer = getSigner();
  const escrow = new ethers.Contract(args.address, ESCROW_ABI, signer);
  const tbusd = new ethers.Contract(CONTRACTS.tbusd, ERC20_ABI, signer);

  // Get amount and approve if needed
  const amount = await escrow.totalAmount();
  const allowance = await tbusd.allowance(signer.address, args.address);

  if (allowance < amount) {
    const approveTx = await tbusd.approve(args.address, amount, { gasLimit: 100000 });
    await approveTx.wait();
  }

  const tx = await escrow.deposit({ gasLimit: 200000 });
  await tx.wait();

  return { success: true, transactionHash: tx.hash, amount: ethers.formatUnits(amount, 6) };
}

async function release(args) {
  const signer = getSigner();
  const escrow = new ethers.Contract(args.address, ESCROW_ABI, signer);

  const [releaseType, buyer, seller] = await Promise.all([
    escrow.releaseType(),
    escrow.buyer(),
    escrow.seller()
  ]);

  const isBuyer = signer.address.toLowerCase() === buyer.toLowerCase();
  const isSeller = signer.address.toLowerCase() === seller.toLowerCase();

  let tx;
  if (Number(releaseType) === 0) { // Mutual
    tx = await escrow.approveRelease({ gasLimit: 200000 });
  } else if (Number(releaseType) === 1 && isBuyer) { // BuyerProtected
    tx = await escrow.buyerRelease({ gasLimit: 200000 });
  } else if (Number(releaseType) === 2 && isSeller) { // SellerProtected
    tx = await escrow.sellerRelease({ gasLimit: 200000 });
  } else {
    throw new Error("You cannot release from this escrow with your current role");
  }

  await tx.wait();
  return { success: true, transactionHash: tx.hash };
}

async function refund(args) {
  const signer = getSigner();
  const escrow = new ethers.Contract(args.address, ESCROW_ABI, signer);

  const [releaseType, buyer, seller] = await Promise.all([
    escrow.releaseType(),
    escrow.buyer(),
    escrow.seller()
  ]);

  const isBuyer = signer.address.toLowerCase() === buyer.toLowerCase();
  const isSeller = signer.address.toLowerCase() === seller.toLowerCase();

  let tx;
  if (Number(releaseType) === 0) { // Mutual
    tx = await escrow.approveRefund({ gasLimit: 200000 });
  } else if (Number(releaseType) === 1 && isBuyer) { // BuyerProtected
    tx = await escrow.buyerRefund({ gasLimit: 200000 });
  } else if (Number(releaseType) === 2 && isSeller) { // SellerProtected
    tx = await escrow.sellerRefund({ gasLimit: 200000 });
  } else {
    throw new Error("You cannot refund from this escrow with your current role");
  }

  await tx.wait();
  return { success: true, transactionHash: tx.hash };
}

async function getBalance(args) {
  const tbusd = new ethers.Contract(CONTRACTS.tbusd, ERC20_ABI, provider);
  const balance = await tbusd.balanceOf(args.address);
  return { address: args.address, balance: ethers.formatUnits(balance, 6), token: "TBUSD" };
}

async function cancelEscrow(args) {
  const signer = getSigner();
  const escrow = new ethers.Contract(args.address, ESCROW_ABI, signer);

  const tx = await escrow.cancel({ gasLimit: 100000 });
  await tx.wait();

  return { success: true, transactionHash: tx.hash };
}

// MCP Server setup
const server = new Server(
  {
    name: "tbusd-escrow",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Define tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "create_escrow",
        description: "Create a new TBUSD escrow for trustless payment. Returns the escrow contract address. Requires PRIVATE_KEY env var.",
        inputSchema: {
          type: "object",
          properties: {
            buyer: { type: "string", description: "Buyer's Ethereum address (who deposits funds)" },
            seller: { type: "string", description: "Seller's Ethereum address (who receives funds)" },
            amount: { type: "number", description: "Amount in TBUSD (e.g., 100 for $100)" },
            description: { type: "string", description: "Description of what this escrow is for" },
            releaseType: {
              type: "number",
              description: "0=Mutual (both approve), 1=BuyerProtected (buyer controls), 2=SellerProtected (seller controls). Default: 1",
              enum: [0, 1, 2]
            }
          },
          required: ["buyer", "seller", "amount"]
        }
      },
      {
        name: "get_escrow",
        description: "Get details of an escrow contract including status, parties, and amounts.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Escrow contract address" }
          },
          required: ["address"]
        }
      },
      {
        name: "list_escrows",
        description: "List all escrows where an address is buyer or seller.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Ethereum address to look up" }
          },
          required: ["address"]
        }
      },
      {
        name: "accept_terms",
        description: "Accept the terms of an escrow. Both buyer and seller must accept before deposit. Requires PRIVATE_KEY env var.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Escrow contract address" }
          },
          required: ["address"]
        }
      },
      {
        name: "deposit",
        description: "Deposit TBUSD into an escrow (buyer only). Automatically approves token spend. Requires PRIVATE_KEY env var.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Escrow contract address" }
          },
          required: ["address"]
        }
      },
      {
        name: "release",
        description: "Release funds to seller. For Mutual: adds your approval. For BuyerProtected: buyer releases. For SellerProtected: seller releases. Requires PRIVATE_KEY env var.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Escrow contract address" }
          },
          required: ["address"]
        }
      },
      {
        name: "refund",
        description: "Refund funds to buyer. For Mutual: adds your approval. For BuyerProtected: buyer refunds. For SellerProtected: seller refunds. Requires PRIVATE_KEY env var.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Escrow contract address" }
          },
          required: ["address"]
        }
      },
      {
        name: "cancel_escrow",
        description: "Cancel an escrow before it's funded (buyer only). Requires PRIVATE_KEY env var.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Escrow contract address" }
          },
          required: ["address"]
        }
      },
      {
        name: "get_balance",
        description: "Get TBUSD balance for an address.",
        inputSchema: {
          type: "object",
          properties: {
            address: { type: "string", description: "Ethereum address" }
          },
          required: ["address"]
        }
      }
    ]
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    let result;
    switch (name) {
      case "create_escrow":
        result = await createEscrow(args);
        break;
      case "get_escrow":
        result = await getEscrow(args);
        break;
      case "list_escrows":
        result = await listEscrows(args);
        break;
      case "accept_terms":
        result = await acceptTerms(args);
        break;
      case "deposit":
        result = await deposit(args);
        break;
      case "release":
        result = await release(args);
        break;
      case "refund":
        result = await refund(args);
        break;
      case "cancel_escrow":
        result = await cancelEscrow(args);
        break;
      case "get_balance":
        result = await getBalance(args);
        break;
      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  } catch (error) {
    return {
      content: [{ type: "text", text: `Error: ${error.message}` }],
      isError: true
    };
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("TBUSD Escrow MCP Server running on stdio");
}

main().catch(console.error);
