const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory database
const database = {
  teams: new Map(),
  stocks: new Map([
    ['RELIANCE', { symbol: 'RELIANCE', name: 'Reliance Industries', price: 2500 }],
    ['TCS', { symbol: 'TCS', name: 'Tata Consultancy Services', price: 3200 }],
    ['HDFC', { symbol: 'HDFC', name: 'HDFC Bank', price: 2800 }],
    ['INFY', { symbol: 'INFY', name: 'Infosys', price: 1600 }],
    ['ICICIBANK', { symbol: 'ICICIBANK', name: 'ICICI Bank', price: 900 }]
  ]),
  trades: [],
  pendingTrades: new Map(),
  news: [],
  adminPassword: 'admin123',
  gameState: {
    phase: 'waiting', // waiting, portfolio_building, trading, ended
    currentRound: 0,
    totalRounds: 0,
    timeRemaining: 0,
    isActive: false,
    portfolioBuildingTime: 600 // 10 minutes default
  },
  messages: new Map() // teamId -> messages array
};

// Helper functions
function generateTeamCode() {
  return Math.random().toString(36).substr(2, 6).toUpperCase();
}

function calculatePortfolioValue(team) {
  let totalValue = team.cash;
  for (const [symbol, quantity] of Object.entries(team.holdings)) {
    if (quantity > 0) {
      totalValue += quantity * database.stocks.get(symbol).price;
    }
  }
  // Add short selling value
  for (const [symbol, quantity] of Object.entries(team.shortHoldings)) {
    if (quantity > 0) {
      totalValue -= quantity * database.stocks.get(symbol).price;
    }
  }
  return totalValue;
}

function getLeaderboard() {
  const teams = Array.from(database.teams.values()).map(team => ({
    id: team.id,
    name: team.name,
    portfolioValue: calculatePortfolioValue(team),
    cash: team.cash,
    profit: calculatePortfolioValue(team) - team.startingBalance
  })).sort((a, b) => b.portfolioValue - a.portfolioValue);
  
  return teams;
}

function broadcastUpdate(event, data) {
  io.emit(event, data);
}

// Timer management
let gameTimer = null;

function startTimer() {
  if (gameTimer) clearInterval(gameTimer);
  
  gameTimer = setInterval(() => {
    if (database.gameState.timeRemaining > 0) {
      database.gameState.timeRemaining--;
      broadcastUpdate('timer_update', {
        timeRemaining: database.gameState.timeRemaining,
        phase: database.gameState.phase
      });
    } else {
      clearInterval(gameTimer);
      handleRoundEnd();
    }
  }, 1000);
}

function handleRoundEnd() {
  if (database.gameState.phase === 'portfolio_building') {
    database.gameState.phase = 'trading';
    database.gameState.currentRound = 1;
    broadcastUpdate('phase_changed', {
      phase: 'trading',
      message: 'Portfolio building completed! Trading rounds starting...'
    });
  } else if (database.gameState.phase === 'trading') {
    if (database.gameState.currentRound < database.gameState.totalRounds) {
      database.gameState.currentRound++;
      broadcastUpdate('round_changed', {
        round: database.gameState.currentRound,
        totalRounds: database.gameState.totalRounds
      });
    } else {
      database.gameState.phase = 'ended';
      database.gameState.isActive = false;
      broadcastUpdate('game_ended', {
        leaderboard: getLeaderboard()
      });
    }
  }
}

// Routes
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Socket connections
io.on('connection', (socket) => {
  console.log('New client connected:', socket.id);

  // Admin authentication
  socket.on('admin_login', (data) => {
    if (data.password === database.adminPassword) {
      socket.join('admin');
      socket.emit('admin_authenticated', {
        teams: Array.from(database.teams.values()),
        stocks: Array.from(database.stocks.values()),
        gameState: database.gameState,
        news: database.news,
        leaderboard: getLeaderboard(),
        trades: database.trades
      });
    } else {
      socket.emit('admin_error', 'Invalid password');
    }
  });

  // Team authentication
  socket.on('team_login', (data) => {
    const team = Array.from(database.teams.values()).find(t => t.joinCode === data.joinCode);
    if (team) {
      socket.join(`team_${team.id}`);
      socket.teamId = team.id;
      socket.emit('team_authenticated', {
        team: team,
        allTeams: Array.from(database.teams.values()).map(t => ({ id: t.id, name: t.name })),
        stocks: Array.from(database.stocks.values()),
        gameState: database.gameState,
        news: database.news,
        leaderboard: getLeaderboard(),
        messages: database.messages.get(team.id) || []
      });
    } else {
      socket.emit('team_error', 'Invalid join code');
    }
  });

  // Admin operations
  socket.on('create_team', (data) => {
    if (socket.rooms.has('admin')) {
      const teamId = uuidv4();
      const joinCode = generateTeamCode();
      const team = {
        id: teamId,
        name: data.name,
        joinCode: joinCode,
        cash: data.startingBalance || 100000,
        startingBalance: data.startingBalance || 100000,
        holdings: {},
        shortHoldings: {},
        trades: [],
        shortSellingLimit: (data.startingBalance || 100000) * 0.7
      };
      
      database.teams.set(teamId, team);
      database.messages.set(teamId, []);
      
      // Broadcast team list update to all connected teams
      const teamList = Array.from(database.teams.values()).map(t => ({ id: t.id, name: t.name }));
      io.emit('teams_updated', teamList);
      
      broadcastUpdate('team_created', team);
      socket.emit('operation_success', `Team ${data.name} created with join code: ${joinCode}`);
    }
  });

  socket.on('update_stock_price', (data) => {
    if (socket.rooms.has('admin')) {
      const stock = database.stocks.get(data.symbol);
      if (stock) {
        stock.price = Math.max(1, data.price);
        broadcastUpdate('stock_price_updated', stock);
        socket.emit('operation_success', `${data.symbol} price updated to ₹${stock.price}`);
      }
    }
  });

  socket.on('start_portfolio_building', (data) => {
    if (socket.rooms.has('admin')) {
      database.gameState.phase = 'portfolio_building';
      database.gameState.isActive = true;
      database.gameState.timeRemaining = data.duration || database.gameState.portfolioBuildingTime;
      database.gameState.portfolioBuildingTime = data.duration || database.gameState.portfolioBuildingTime;
      startTimer();
      broadcastUpdate('game_started', database.gameState);
    }
  });

  socket.on('start_trading_rounds', (data) => {
    if (socket.rooms.has('admin')) {
      database.gameState.phase = 'trading';
      database.gameState.currentRound = 1;
      database.gameState.totalRounds = data.rounds || 5;
      database.gameState.timeRemaining = data.roundDuration || 300; // 5 minutes default
      database.gameState.roundDuration = data.roundDuration || 300;
      startTimer();
      broadcastUpdate('trading_started', database.gameState);
    }
  });

  socket.on('broadcast_news', (data) => {
    if (socket.rooms.has('admin')) {
      const news = {
        id: uuidv4(),
        title: data.title,
        content: data.content,
        timestamp: new Date(),
        priority: data.priority || 'normal'
      };
      database.news.push(news);
      broadcastUpdate('news_broadcast', news);
      socket.emit('operation_success', 'News broadcasted successfully');
    }
  });

  socket.on('reset_platform', () => {
    if (socket.rooms.has('admin')) {
      database.teams.clear();
      database.trades = [];
      database.pendingTrades.clear();
      database.news = [];
      database.messages.clear();
      database.gameState = {
        phase: 'waiting',
        currentRound: 0,
        totalRounds: 0,
        timeRemaining: 0,
        isActive: false,
        portfolioBuildingTime: 600
      };
      if (gameTimer) clearInterval(gameTimer);
      broadcastUpdate('platform_reset', {});
      socket.emit('operation_success', 'Platform reset successfully');
    }
  });

  // Team operations
  socket.on('market_trade', (data) => {
    const team = database.teams.get(socket.teamId);
    if (!team) {
      socket.emit('trade_error', 'Team not found');
      return;
    }

    // Market trading only allowed during portfolio building phase
    if (database.gameState.phase !== 'portfolio_building') {
      socket.emit('trade_error', 'Market trading only available during portfolio building phase');
      return;
    }

    const stock = database.stocks.get(data.symbol);
    if (!stock) {
      socket.emit('trade_error', 'Invalid stock symbol');
      return;
    }

    console.log(`Market trade attempt: ${team.name} wants to ${data.type} ${data.quantity} ${data.symbol} at ₹${stock.price}`);

    const totalCost = data.quantity * stock.price;
    
    if (data.type === 'buy') {
      if (team.cash < totalCost) {
        socket.emit('trade_error', `Insufficient funds. Need ₹${totalCost.toLocaleString()}, have ₹${team.cash.toLocaleString()}`);
        return;
      }
      
      team.cash -= totalCost;
      team.holdings[data.symbol] = (team.holdings[data.symbol] || 0) + data.quantity;
      console.log(`${team.name} bought ${data.quantity} ${data.symbol} for ₹${totalCost}`);
      
    } else if (data.type === 'sell') {
      if ((team.holdings[data.symbol] || 0) < data.quantity) {
        socket.emit('trade_error', `Insufficient holdings. Need ${data.quantity} shares, have ${team.holdings[data.symbol] || 0}`);
        return;
      }
      
      team.cash += totalCost;
      team.holdings[data.symbol] -= data.quantity;
      console.log(`${team.name} sold ${data.quantity} ${data.symbol} for ₹${totalCost}`);
      
    } else if (data.type === 'short_sell') {
      const shortValue = data.quantity * stock.price;
      const currentShortValue = getCurrentShortValue(team);
      const availableShortLimit = team.shortSellingLimit - currentShortValue;
      
      if (shortValue > availableShortLimit) {
        socket.emit('trade_error', `Short selling limit exceeded. Available: ₹${availableShortLimit.toLocaleString()}`);
        return;
      }
      
      team.cash += totalCost;
      team.shortHoldings[data.symbol] = (team.shortHoldings[data.symbol] || 0) + data.quantity;
      console.log(`${team.name} short sold ${data.quantity} ${data.symbol} for ₹${totalCost}`);
      
    } else if (data.type === 'cover_short') {
      if ((team.shortHoldings[data.symbol] || 0) < data.quantity) {
        socket.emit('trade_error', `Insufficient short positions. Need ${data.quantity} shares, have ${team.shortHoldings[data.symbol] || 0}`);
        return;
      }
      
      if (team.cash < totalCost) {
        socket.emit('trade_error', `Insufficient funds to cover short. Need ₹${totalCost.toLocaleString()}, have ₹${team.cash.toLocaleString()}`);
        return;
      }
      
      team.cash -= totalCost;
      team.shortHoldings[data.symbol] -= data.quantity;
      console.log(`${team.name} covered ${data.quantity} ${data.symbol} short for ₹${totalCost}`);
    }

    const trade = {
      id: uuidv4(),
      teamId: team.id,
      teamName: team.name,
      symbol: data.symbol,
      type: data.type,
      quantity: data.quantity,
      price: stock.price,
      timestamp: new Date(),
      tradeType: 'market'
    };

    team.trades.push(trade);
    database.trades.push(trade);

    socket.emit('trade_success', {
      trade: trade,
      newBalance: team.cash,
      newHoldings: team.holdings,
      newShortHoldings: team.shortHoldings,
      message: `Successfully ${data.type === 'buy' ? 'bought' : data.type === 'sell' ? 'sold' : data.type === 'short_sell' ? 'short sold' : 'covered'} ${data.quantity} ${data.symbol}`
    });

    broadcastUpdate('leaderboard_update', getLeaderboard());
    
    // Broadcast trade to admin
    io.to('admin').emit('new_trade', trade);
  });

  function getCurrentShortValue(team) {
    let shortValue = 0;
    for (const [symbol, quantity] of Object.entries(team.shortHoldings)) {
      shortValue += quantity * database.stocks.get(symbol).price;
    }
    return shortValue;
  }

  socket.on('create_peer_trade', (data) => {
    const team = database.teams.get(socket.teamId);
    if (!team) {
      socket.emit('trade_error', 'Team not found');
      return;
    }

    // Peer trading only allowed during trading phase
    if (database.gameState.phase !== 'trading') {
      socket.emit('trade_error', 'Peer trading only available during trading rounds');
      return;
    }

    const stock = database.stocks.get(data.symbol);
    if (!stock) {
      socket.emit('trade_error', 'Invalid stock symbol');
      return;
    }

    const targetTeam = Array.from(database.teams.values()).find(t => t.name === data.targetTeam);
    if (!targetTeam || targetTeam.id === team.id) {
      socket.emit('trade_error', 'Invalid target team');
      return;
    }

    console.log(`Creating peer trade: ${team.name} wants to ${data.type} ${data.quantity} ${data.symbol} with ${targetTeam.name} at ₹${data.price}`);

    // Validate trade feasibility based on current holdings
    if (data.type === 'sell') {
      const availableShares = team.holdings[data.symbol] || 0;
      if (availableShares < data.quantity) {
        socket.emit('trade_error', `Insufficient holdings. You have ${availableShares} ${data.symbol}, need ${data.quantity}`);
        return;
      }
    } else if (data.type === 'buy') {
      const totalCost = data.quantity * data.price;
      if (team.cash < totalCost) {
        socket.emit('trade_error', `Insufficient funds. Need ₹${totalCost.toLocaleString()}, have ₹${team.cash.toLocaleString()}`);
        return;
      }
    }

    const tradeId = uuidv4();
    const pendingTrade = {
      id: tradeId,
      initiatorId: team.id,
      initiatorName: team.name,
      targetId: targetTeam.id,
      targetName: targetTeam.name,
      symbol: data.symbol,
      type: data.type,
      quantity: data.quantity,
      price: data.price,
      timestamp: new Date(),
      status: 'pending'
    };

    database.pendingTrades.set(tradeId, pendingTrade);
    
    console.log(`Trade request created: ${tradeId}`);
    
    // Notify target team
    io.to(`team_${targetTeam.id}`).emit('trade_request', pendingTrade);
    socket.emit('trade_created', pendingTrade);
    
    // Notify admin
    io.to('admin').emit('new_trade_request', pendingTrade);
  });

  socket.on('respond_to_trade', (data) => {
    const trade = database.pendingTrades.get(data.tradeId);
    if (!trade) {
      socket.emit('trade_error', 'Trade request not found');
      return;
    }

    const respondingTeam = database.teams.get(socket.teamId);
    const initiatingTeam = database.teams.get(trade.initiatorId);

    if (!respondingTeam || !initiatingTeam) {
      socket.emit('trade_error', 'Invalid teams');
      return;
    }

    if (data.response === 'accept') {
      console.log(`${respondingTeam.name} accepting trade from ${initiatingTeam.name}`);
      
      const totalCost = trade.quantity * trade.price;

      if (trade.type === 'buy') {
        // Initiator buys, responder sells
        const responderHoldings = respondingTeam.holdings[trade.symbol] || 0;
        if (responderHoldings < trade.quantity) {
          socket.emit('trade_error', `Insufficient holdings to fulfill trade. Have ${responderHoldings}, need ${trade.quantity}`);
          database.pendingTrades.delete(data.tradeId);
          return;
        }
        if (initiatingTeam.cash < totalCost) {
          socket.emit('trade_error', `Counterparty has insufficient funds. Need ₹${totalCost.toLocaleString()}`);
          database.pendingTrades.delete(data.tradeId);
          return;
        }

        // Execute trade
        initiatingTeam.cash -= totalCost;
        initiatingTeam.holdings[trade.symbol] = (initiatingTeam.holdings[trade.symbol] || 0) + trade.quantity;
        
        respondingTeam.cash += totalCost;
        respondingTeam.holdings[trade.symbol] -= trade.quantity;
        
        console.log(`Trade executed: ${initiatingTeam.name} bought ${trade.quantity} ${trade.symbol} from ${respondingTeam.name} for ₹${totalCost}`);
        
      } else if (trade.type === 'sell') {
        // Initiator sells, responder buys
        if (respondingTeam.cash < totalCost) {
          socket.emit('trade_error', `Insufficient funds to buy. Need ₹${totalCost.toLocaleString()}, have ₹${respondingTeam.cash.toLocaleString()}`);
          database.pendingTrades.delete(data.tradeId);
          return;
        }
        const initiatorHoldings = initiatingTeam.holdings[trade.symbol] || 0;
        if (initiatorHoldings < trade.quantity) {
          socket.emit('trade_error', `Counterparty has insufficient holdings. Have ${initiatorHoldings}, need ${trade.quantity}`);
          database.pendingTrades.delete(data.tradeId);
          return;
        }

        // Execute trade
        respondingTeam.cash -= totalCost;
        respondingTeam.holdings[trade.symbol] = (respondingTeam.holdings[trade.symbol] || 0) + trade.quantity;
        
        initiatingTeam.cash += totalCost;
        initiatingTeam.holdings[trade.symbol] -= trade.quantity;
        
        console.log(`Trade executed: ${initiatingTeam.name} sold ${trade.quantity} ${trade.symbol} to ${respondingTeam.name} for ₹${totalCost}`);
      }

      // Record completed trade
      const completedTrade = {
        id: uuidv4(),
        initiatorId: trade.initiatorId,
        initiatorName: trade.initiatorName,
        targetId: trade.targetId,
        targetName: trade.targetName,
        symbol: trade.symbol,
        type: trade.type,
        quantity: trade.quantity,
        price: trade.price,
        timestamp: new Date(),
        tradeType: 'peer'
      };

      database.trades.push(completedTrade);
      initiatingTeam.trades.push(completedTrade);
      respondingTeam.trades.push(completedTrade);

      // Notify both teams
      io.to(`team_${trade.initiatorId}`).emit('trade_completed', {
        trade: completedTrade,
        newBalance: initiatingTeam.cash,
        newHoldings: initiatingTeam.holdings,
        message: `Trade completed with ${respondingTeam.name}`
      });
      io.to(`team_${trade.targetId}`).emit('trade_completed', {
        trade: completedTrade,
        newBalance: respondingTeam.cash,
        newHoldings: respondingTeam.holdings,
        message: `Trade completed with ${initiatingTeam.name}`
      });

      // Notify admin
      io.to('admin').emit('trade_completed_admin', completedTrade);

      broadcastUpdate('leaderboard_update', getLeaderboard());
      
    } else {
      console.log(`${respondingTeam.name} rejected trade from ${initiatingTeam.name}`);
      
      // Notify initiator of rejection
      io.to(`team_${trade.initiatorId}`).emit('trade_rejected', {
        message: `${respondingTeam.name} rejected your trade request`
      });
    }

    database.pendingTrades.delete(data.tradeId);
  });

  socket.on('send_message', (data) => {
    const team = database.teams.get(socket.teamId);
    if (!team) {
      socket.emit('message_error', 'Team not found');
      return;
    }

    const targetTeam = Array.from(database.teams.values()).find(t => t.name === data.targetTeam);
    if (!targetTeam) {
      socket.emit('message_error', 'Target team not found');
      return;
    }

    if (targetTeam.id === team.id) {
      socket.emit('message_error', 'Cannot send message to yourself');
      return;
    }

    const message = {
      id: uuidv4(),
      fromId: team.id,
      fromName: team.name,
      toId: targetTeam.id,
      toName: targetTeam.name,
      content: data.message,
      timestamp: new Date()
    };

    // Store message for both teams
    if (!database.messages.has(team.id)) database.messages.set(team.id, []);
    if (!database.messages.has(targetTeam.id)) database.messages.set(targetTeam.id, []);
    
    database.messages.get(team.id).push(message);
    database.messages.get(targetTeam.id).push(message);

    // Send to both teams
    io.to(`team_${team.id}`).emit('new_message', message);
    io.to(`team_${targetTeam.id}`).emit('new_message', message);
    
    // Send to admin
    io.to('admin').emit('new_message', message);
    
    socket.emit('message_success', 'Message sent successfully');
  });

  socket.on('download_tradebook', (data) => {
    if (socket.rooms.has('admin')) {
      const team = database.teams.get(data.teamId);
      if (team) {
        socket.emit('tradebook_data', {
          teamName: team.name,
          trades: team.trades
        });
      }
    } else if (socket.teamId) {
      const team = database.teams.get(socket.teamId);
      if (team) {
        socket.emit('tradebook_data', {
          teamName: team.name,
          trades: team.trades
        });
      }
    }
  });

  socket.on('download_general_tradebook', () => {
    if (socket.rooms.has('admin')) {
      socket.emit('general_tradebook_data', {
        trades: database.trades,
        teams: Array.from(database.teams.values())
      });
    }
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Mock Trading Platform running on port ${PORT}`);
  console.log(`📊 Access locally at http://localhost:${PORT}`);
  console.log(`🌐 Access from network at http://192.168.0.198:${PORT}`);
  console.log(`🔑 Admin password: admin123`);
});